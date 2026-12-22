import type {
  BlobStore,
  StoreCallEnd,
  StoreCallEvent,
  StoreCallOperation,
  StoreErrorKind,
  StoreObserver,
} from "./blob-store-core.ts";
import { isStoreError } from "./blob-store-core.ts";

type Outcome = StoreCallEnd["outcome"];
type AnyFn = (...args: unknown[]) => unknown;

const HASH = /^[0-9a-f]{64}$/;
const HASH_FIRST = new Set<StoreCallOperation>([
  "putStream",
  "get",
  "getStream",
  "getRangeUnverified",
  "getFile",
  "has",
  "stat",
  "remove",
  "removeIf",
  "share",
  "uploadLink",
]);

let nextId = 0;

function notify(observer: StoreObserver, event: StoreCallEvent): void {
  try {
    const result: unknown = observer(Object.freeze(event));
    if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function") {
      (result as PromiseLike<unknown>).then(undefined, () => {});
    }
  } catch {
    // An observer never changes a call's result.
  }
}

function signalOf(args: unknown[]): AbortSignal | undefined {
  const last = args.at(-1) as { signal?: unknown } | undefined;
  return last && typeof last === "object" && last.signal instanceof AbortSignal
    ? last.signal
    : undefined;
}

interface Finish {
  bytes: number;
  hash?: string;
  failure?: unknown;
  cancelled?: boolean;
}

function begin(
  observer: StoreObserver,
  scheme: string,
  operation: StoreCallOperation,
  args: unknown[],
): (finish: Finish) => void {
  const id = ++nextId;
  const given = HASH_FIRST.has(operation) && typeof args[0] === "string" && HASH.test(args[0]);
  let hash: string | undefined = given ? (args[0] as string) : undefined;
  const signal = signalOf(args);
  const started = performance.now();
  notify(observer, {
    phase: "start",
    id,
    operation,
    scheme,
    ...(hash === undefined ? {} : { hash }),
  });
  let ended = false;
  return (finish) => {
    if (ended) return;
    ended = true;
    if (finish.hash !== undefined) hash = finish.hash;
    const failed = "failure" in finish;
    const outcome: Outcome =
      finish.cancelled || (failed && signal?.aborted) ? "cancelled" : failed ? "failed" : "ok";
    const errorKind: StoreErrorKind | undefined =
      outcome === "failed" && isStoreError(finish.failure) ? finish.failure.kind : undefined;
    notify(observer, {
      phase: "end",
      id,
      operation,
      scheme,
      ...(hash === undefined ? {} : { hash }),
      bytes: finish.bytes,
      durationMs: Math.max(0, performance.now() - started),
      outcome,
      ...(errorKind === undefined ? {} : { errorKind }),
    });
  };
}

/** Passes a stream's chunks through, telling `onEnd` once how it ended. */
function tap(
  inner: ReadableStream<Uint8Array>,
  onChunk: (chunk: Uint8Array) => void,
  onEnd: (how: { failure: unknown } | { cancelled: true } | undefined) => void,
): ReadableStream<Uint8Array> {
  const reader = inner.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) {
            controller.close();
            onEnd(undefined);
            return;
          }
          onChunk(next.value);
          controller.enqueue(next.value);
        } catch (failure) {
          controller.error(failure);
          onEnd({ failure });
        }
      },
      async cancel(reason) {
        onEnd({ cancelled: true });
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

function sourceSize(source: unknown): number {
  if (typeof source === "string") return new TextEncoder().encode(source).byteLength;
  if (source instanceof Blob) return source.size;
  const sized = source as { byteLength?: unknown } | null;
  return typeof sized?.byteLength === "number" ? sized.byteLength : 0;
}

async function sizeOf(fileSize: (path: string) => Promise<number>, path: unknown): Promise<number> {
  try {
    return await fileSize(path as string);
  } catch {
    return 0;
  }
}

/** Replaces the store's methods in place with ones that tell `observer` when each call starts and ends. */
export function observeStore(
  store: BlobStore,
  scheme: string,
  observer: StoreObserver,
  fileSize: (path: string) => Promise<number>,
): void {
  const target = store as unknown as Record<string, AnyFn | undefined>;
  const replace = (name: StoreCallOperation, make: (original: AnyFn) => AnyFn): void => {
    const original = target[name];
    if (typeof original !== "function") return;
    target[name] = make((...args) => original.call(store, ...args));
  };

  const promised = (
    name: StoreCallOperation,
    measure: (args: unknown[], result: unknown) => Promise<Finish> | Finish,
  ): void =>
    replace(name, (call) => async (...args) => {
      const end = begin(observer, scheme, name, args);
      let result: unknown;
      try {
        result = await call(...args);
      } catch (failure) {
        end({ bytes: 0, failure });
        throw failure;
      }
      let finish: Finish = { bytes: 0 };
      try {
        finish = await measure(args, result);
      } catch {
        // Measuring never changes a call's result.
      }
      end(finish);
      return result;
    });

  promised("describe", () => ({ bytes: 0 }));
  promised("has", () => ({ bytes: 0 }));
  promised("stat", () => ({ bytes: 0 }));
  promised("remove", () => ({ bytes: 0 }));
  promised("removeIf", () => ({ bytes: 0 }));
  promised("share", () => ({ bytes: 0 }));
  promised("uploadLink", () => ({ bytes: 0 }));
  promised("get", (_args, result) => ({ bytes: (result as Uint8Array).byteLength }));
  promised("putStream", (args) => ({
    bytes: (args[2] as { size?: number } | undefined)?.size ?? 0,
  }));
  promised("putFile", async (args, result) => ({
    bytes: await sizeOf(fileSize, args[0]),
    hash: result as string,
  }));
  promised("getFile", async (args) => ({ bytes: await sizeOf(fileSize, args[1]) }));

  // put counts a stream source as it passes and measures any other source up front.
  replace("put", (call) => async (...args) => {
    const end = begin(observer, scheme, "put", args);
    let counted = 0;
    const source = args[0];
    const sized = source instanceof ReadableStream;
    const forward = sized
      ? [
          tap(
            source as ReadableStream<Uint8Array>,
            (c) => (counted += c.byteLength),
            () => {},
          ),
          ...args.slice(1),
        ]
      : args;
    let hash: unknown;
    try {
      hash = await call(...forward);
    } catch (failure) {
      end({ bytes: counted, failure });
      throw failure;
    }
    end({ bytes: sized ? counted : sourceSize(source), hash: hash as string });
    return hash;
  });

  const streamed = (name: StoreCallOperation): void =>
    replace(name, (call) => async (...args) => {
      const end = begin(observer, scheme, name, args);
      let stream: ReadableStream<Uint8Array>;
      try {
        stream = (await call(...args)) as ReadableStream<Uint8Array>;
      } catch (failure) {
        end({ bytes: 0, failure });
        throw failure;
      }
      let delivered = 0;
      return tap(
        stream,
        (chunk) => (delivered += chunk.byteLength),
        (how) =>
          end(
            how === undefined
              ? { bytes: delivered }
              : "failure" in how
                ? { bytes: delivered, failure: how.failure }
                : { bytes: delivered, cancelled: true },
          ),
      );
    });
  streamed("getStream");
  streamed("getRangeUnverified");

  const listed = (name: StoreCallOperation): void =>
    replace(name, (call) => (...args) => {
      const end = begin(observer, scheme, name, args);
      let it: AsyncIterator<unknown>;
      try {
        it = (call(...args) as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      } catch (failure) {
        end({ bytes: 0, failure });
        throw failure;
      }
      const failing = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
          return await run();
        } catch (failure) {
          end({ bytes: 0, failure });
          throw failure;
        }
      };
      const iterator: AsyncIterableIterator<unknown> = {
        async next(...a) {
          const result = await failing(() => it.next(...a));
          if (result.done) end({ bytes: 0 });
          return result;
        },
        async return(value) {
          end({ bytes: 0, cancelled: true });
          return it.return ? it.return(value) : { done: true, value };
        },
        [Symbol.asyncIterator]() {
          return iterator;
        },
      };
      const thrower = it.throw?.bind(it);
      if (thrower) iterator.throw = (e) => failing(() => thrower(e));
      return iterator;
    });
  listed("list");
  listed("listEntries");
}
