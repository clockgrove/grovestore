import {
  type BlobStore,
  type CallOptions,
  isStoreError,
  type ReadonlyBlobStore,
  type RemoveCondition,
  type RemoveResult,
  StoreError,
} from "./blob-store-core.ts";

/** How many calls a bulk call runs at once when no `concurrency` is given. */
export const DEFAULT_BULK_CONCURRENCY = 8;

/** Inputs of a bulk call: any iterable or async iterable, such as an array or `store.list()`. */
export type BulkInputs<T> = Iterable<T> | AsyncIterable<T>;

/** Options of every bulk call. `concurrency` is how many calls run at once; `stopOnError` ends the call at the first failure. */
export interface BulkOptions extends CallOptions {
  concurrency?: number;
  stopOnError?: boolean;
}

/** The outcome of one input: its value, or the `StoreError` it failed with. */
export type BulkResult<I, V> =
  { input: I; ok: true; value: V } | { input: I; ok: false; error: StoreError };

/** What `runMany` hands each work call: a signal that aborts when the bulk call ends early. */
export interface BulkWorkOptions {
  signal: AbortSignal;
}

type Outcome<I, V> = BulkResult<I, V>;

function iteratorOf<T>(inputs: BulkInputs<T>): AsyncIterator<T> | Iterator<T> {
  // A string is an Iterable<string> too, but its characters are never meant as inputs.
  if ((typeof inputs !== "object" && typeof inputs !== "function") || inputs === null)
    throw new StoreError("invalid_input", "inputs must be an iterable or async iterable object");
  const source = inputs as Partial<AsyncIterable<T> & Iterable<T>>;
  const asyncIterator = source[Symbol.asyncIterator];
  if (typeof asyncIterator === "function") return asyncIterator.call(source);
  const iterator = source[Symbol.iterator];
  if (typeof iterator === "function") return iterator.call(source);
  throw new StoreError("invalid_input", "inputs must be an iterable or async iterable object");
}

/** Runs `work` over `inputs`, a bounded number at a time, and yields one result per input in completion order. Inputs are pulled only as slots free up. */
export async function* runMany<I, V>(
  inputs: BulkInputs<I>,
  work: (input: I, options: BulkWorkOptions) => Promise<V>,
  options: BulkOptions = {},
): AsyncGenerator<BulkResult<I, V>, void, undefined> {
  const concurrency = options.concurrency ?? DEFAULT_BULK_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw new StoreError("invalid_input", "concurrency must be a positive integer", {
      details: { option: "concurrency" },
    });
  const user = options.signal;
  if (user?.aborted) throw user.reason;

  const internal = new AbortController();
  const signal = user ? AbortSignal.any([user, internal.signal]) : internal.signal;
  const iterator = iteratorOf(inputs);
  const ready: Outcome<I, V>[] = [];
  const settling = new Set<Promise<void>>();
  let exhausted = false;
  let running = 0;
  let fatal: { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  const fail = (error: unknown) => {
    fatal ??= { error };
    internal.abort();
  };
  user?.addEventListener("abort", notify);

  const start = (input: I) => {
    running++;
    const call = (async () => work(input, { signal }))().then(
      (value) => {
        ready.push({ input, ok: true, value });
      },
      (error: unknown) => {
        if (user?.aborted || internal.signal.aborted) return;
        if (!isStoreError(error)) fail(error);
        else if (options.stopOnError) fail(error);
        else ready.push({ input, ok: false, error });
      },
    );
    const tracked = call.finally(() => {
      running--;
      settling.delete(tracked);
      notify();
    });
    settling.add(tracked);
  };

  try {
    while (true) {
      if (user?.aborted) throw user.reason;
      if (fatal) throw fatal.error;
      if (!exhausted && running + ready.length < concurrency) {
        let next: IteratorResult<I>;
        try {
          next = await iterator.next();
        } catch (error) {
          exhausted = true;
          throw error;
        }
        if (next.done) exhausted = true;
        else if (user?.aborted || fatal) {
          continue;
        } else start(next.value);
        continue;
      }
      const result = ready.shift();
      if (result) {
        yield result;
        continue;
      }
      if (exhausted && running === 0) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    internal.abort();
    user?.removeEventListener("abort", notify);
    await Promise.allSettled(settling);
    if (!exhausted) {
      try {
        await iterator.return?.();
      } catch {}
    }
  }
}

/** Options of `putFiles`. `refresh` is passed to each `putFile`. */
export interface PutFilesOptions extends BulkOptions {
  refresh?: boolean;
}

/** Stores each file path with `putFile`; each result's value is the blob's hash. */
export function putFiles(
  store: Pick<BlobStore, "putFile">,
  paths: BulkInputs<string>,
  options: PutFilesOptions = {},
): AsyncGenerator<BulkResult<string, string>, void, undefined> {
  const { refresh, ...rest } = options;
  return runMany(
    paths,
    (path, { signal }) =>
      store.putFile(path, { signal, ...(refresh === true ? { refresh: true } : {}) }),
    rest,
  );
}

/** A blob to fetch and the file to write it to. */
export interface FileTarget {
  hash: string;
  path: string;
}

/** Writes each blob to its file with `getFile`; each result's value is the path written. */
export function getFiles(
  store: Pick<ReadonlyBlobStore, "getFile">,
  targets: BulkInputs<FileTarget>,
  options: BulkOptions = {},
): AsyncGenerator<BulkResult<FileTarget, string>, void, undefined> {
  return runMany(
    targets,
    async (target, { signal }) => {
      if (!target || typeof target.hash !== "string" || typeof target.path !== "string")
        throw new StoreError("invalid_input", "a target needs a string hash and a string path");
      await store.getFile(target.hash, target.path, { signal });
      return target.path;
    },
    options,
  );
}

/** A hash, or an object that carries one such as a `listEntries()` entry. */
export type HashInput = string | { hash: string };

/** Checks each hash with `has`; each result's value is whether the blob exists. */
export function hasMany(
  store: Pick<ReadonlyBlobStore, "has">,
  hashes: BulkInputs<HashInput>,
  options: BulkOptions = {},
): AsyncGenerator<BulkResult<HashInput, boolean>, void, undefined> {
  return runMany(
    hashes,
    (input, { signal }) => {
      const hash = typeof input === "string" ? input : (input as { hash: string } | null)?.hash;
      return store.has(hash as string, { signal });
    },
    options,
  );
}

/** A hash to remove, or an object with its own `condition`. */
export type RemoveTarget = string | { hash: string; condition?: RemoveCondition };

/** Options of `removeMany`. `condition` applies to every input that has none of its own. */
export interface RemoveManyOptions extends BulkOptions {
  condition?: RemoveCondition;
}

const unsupported = () =>
  new StoreError("unsupported", "this store cannot remove blobs", {
    details: { operation: "remove" },
  });

/** Removes each blob with `remove`, or with `removeIf` where a condition applies; each result's value is a `RemoveResult`. */
export async function* removeMany(
  store: Pick<BlobStore, "remove" | "removeIf">,
  targets: BulkInputs<RemoveTarget>,
  options: RemoveManyOptions = {},
): AsyncGenerator<BulkResult<RemoveTarget, RemoveResult>, void, undefined> {
  if (typeof store.remove !== "function" && typeof store.removeIf !== "function")
    throw unsupported();
  const { condition: shared, ...rest } = options;
  yield* runMany(
    targets,
    async (target, { signal }): Promise<RemoveResult> => {
      const hash = typeof target === "string" ? target : (target as { hash: string })?.hash;
      const condition = (typeof target === "object" ? target?.condition : undefined) ?? shared;
      if (condition !== undefined) {
        if (typeof store.removeIf !== "function") throw unsupported();
        return store.removeIf(hash, condition, { signal });
      }
      if (typeof store.remove !== "function") throw unsupported();
      return (await store.remove(hash, { signal }))
        ? { status: "removed" }
        : { status: "kept", reason: "missing" };
    },
    rest,
  );
}
