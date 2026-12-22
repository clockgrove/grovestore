import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type AdapterContext,
  type BlobStore,
  type CallOptions,
  DEFAULT_IDLE_TIMEOUT_MS,
  isStoreError,
  openBlobStore,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
} from "../src/index.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);
const fresh = async (): Promise<string> => {
  const dir = await tempDir("abort-");
  dirs.push(dir);
  return dir;
};
const openFile = async (root: string): Promise<BlobStore> =>
  openBlobStore(pathToFileURL(root).href);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const never = <T>() => new Promise<T>(() => {});

const customStore = (
  backend: StoreBackend | ((context: AdapterContext) => StoreBackend),
  options: { idleTimeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<BlobStore> => {
  const adapter: StoreAdapter = {
    scheme: "custom",
    open: (_uri, context) => (typeof backend === "function" ? backend(context) : backend),
  };
  return openBlobStore("custom://x/", { adapters: [adapter], ...options });
};

const slowBackend = (): StoreBackend => ({
  describe: () => never(),
  get: () => never(),
  has: () => never(),
  put: () => never(),
});

const oldStyle = (): StoreBackend => {
  const blobs = new Map<string, Uint8Array>();
  return {
    describe: async () => ({ identity: "old", auth: "none" }),
    get: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "missing");
      return bytes;
    },
    has: async (hash) => blobs.has(hash),
    put: async (hash, bytes) => {
      blobs.set(hash, bytes);
    },
  };
};

const reasonOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => assert.fail("expected a rejection"),
    (error) => error,
  );

describe("an aborted signal", () => {
  it("rejects every method before any work, with the exact reason", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const reason = new Error("stop");
    const options = { signal: AbortSignal.abort(reason) };
    const hash = sha(enc("x"));
    const calls: Array<() => Promise<unknown>> = [
      () => store.describe(options),
      () => store.put(enc("x"), options),
      () => store.get(hash, options),
      () => store.has(hash, options),
      () => store.putStream(hash, new Blob([enc("x")]).stream(), { size: 1, ...options }),
      () => store.getStream(hash, options),
      () => store.putFile(join(root, "none"), options),
      () => store.getFile(hash, join(root, "out"), options),
      () => store.removeIf?.(hash, { notWrittenAfter: 0 }, options) ?? Promise.reject(reason),
      () => store.remove?.(hash, options) ?? Promise.reject(reason),
      async () => {
        for await (const _ of store.list?.(options) ?? []) assert.fail("listed");
      },
      async () => {
        for await (const _ of store.listEntries?.(options) ?? []) assert.fail("listed");
      },
    ];
    for (const call of calls) {
      const error = await reasonOf(call());
      assert.equal(error, reason);
      assert.equal(isStoreError(error), false);
    }
    assert.equal(await store.has(hash), false);
  });

  it("stops a getStream that is already open", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const hash = await store.put(enc("hello"));
    const controller = new AbortController();
    const stream = await store.getStream(hash, { signal: controller.signal });
    const reader = stream.getReader();
    const reason = new Error("late");
    controller.abort(reason);
    assert.equal(await reasonOf(reader.read()), reason);
  });

  it("ends a listing", async () => {
    const root = await fresh();
    const store = await openFile(root);
    await store.put(enc("a"));
    await store.put(enc("b"));
    const controller = new AbortController();
    const reason = new Error("enough");
    const seen: string[] = [];
    const run = async () => {
      for await (const hash of store.list?.({ signal: controller.signal }) ?? []) {
        seen.push(hash);
        controller.abort(reason);
      }
    };
    assert.equal(await reasonOf(run()), reason);
    assert.equal(seen.length, 1);
  });

  it("calls the return of a backend iterator it stops", async () => {
    let returned = false;
    const store = await customStore({
      ...oldStyle(),
      list: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => never<IteratorResult<string>>(),
          return: async () => {
            returned = true;
            return { done: true as const, value: undefined };
          },
        }),
      }),
    });
    const controller = new AbortController();
    const iterator = store.list?.({ signal: controller.signal })[Symbol.asyncIterator]();
    const pending = reasonOf(iterator?.next() ?? Promise.resolve());
    controller.abort(new Error("x"));
    assert.equal(((await pending) as Error).message, "x");
    assert.equal(returned, true);
  });

  it("leaves nothing behind when a putStream is cut off", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const data = enc("some bytes");
    const hash = sha(data);
    const controller = new AbortController();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(data.slice(0, 4));
      },
      pull: () => never(),
    });
    const reason = new Error("cut");
    const pending = store.putStream(hash, source, { size: data.length, signal: controller.signal });
    await sleep(50);
    controller.abort(reason);
    assert.equal(await reasonOf(pending), reason);
    assert.equal(await store.has(hash), false);
    assert.deepEqual(await readdir(join(root, "sha256")), []);
  });

  it("leaves the target alone when a getFile is cut off", async () => {
    const hash = sha(enc("payload"));
    const dir = await fresh();
    const target = join(dir, "out.bin");
    await writeFile(target, "old");
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc("pay"));
      },
      pull: () => never(),
    });
    const store = await customStore({ ...oldStyle(), getStream: async () => source });
    const controller = new AbortController();
    const reason = new Error("cut");
    const pending = store.getFile(hash, target, { signal: controller.signal });
    await sleep(50);
    controller.abort(reason);
    assert.equal(await reasonOf(pending), reason);
    assert.equal(await readFile(target, "utf8"), "old");
    assert.deepEqual(await readdir(dir), ["out.bin"]);
  });
});

describe("telling an abort from a failure", () => {
  it("a store failure is a StoreError and an abort is not", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const missing = await reasonOf(
      store.get(sha(enc("none")), { signal: new AbortController().signal }),
    );
    assert.ok(isStoreError(missing));
    assert.equal(missing.kind, "not_found");
  });

  it("answers with the reason even when the backend throws something else", async () => {
    const controller = new AbortController();
    const reason = new Error("mine");
    const store = await customStore({
      ...oldStyle(),
      get: () => Promise.reject(new DOMException("aborted", "AbortError")),
    });
    controller.abort(reason);
    assert.ok(isStoreError(await reasonOf(store.get(sha(enc("x"))))));
    assert.equal(await reasonOf(store.get(sha(enc("x")), { signal: controller.signal })), reason);
  });
});

describe("adapters written for 1.1", () => {
  it("work without a signal and reject promptly on abort", async () => {
    const store = await customStore({ ...oldStyle(), get: () => never() });
    const written = await customStore(oldStyle());
    const hash = await written.put(enc("hi"));
    assert.equal(await written.has(hash), true);
    assert.deepEqual(await written.get(hash), enc("hi"));
    const controller = new AbortController();
    const reason = new Error("quick");
    const started = Date.now();
    const pending = reasonOf(store.get(sha(enc("x")), { signal: controller.signal }));
    setTimeout(() => controller.abort(reason), 20);
    assert.equal(await pending, reason);
    assert.ok(Date.now() - started < 1000);
  });

  it("rejects describe, has and put on abort even when the backend never answers", async () => {
    const store = await customStore(slowBackend());
    for (const call of [
      (o: CallOptions) => store.describe(o),
      (o: CallOptions) => store.has(sha(enc("x")), o),
    ]) {
      const controller = new AbortController();
      const pending = reasonOf(call({ signal: controller.signal }));
      controller.abort(new Error("a"));
      assert.equal(((await pending) as Error).message, "a");
    }
  });

  it("rejects an aborted write promptly when the backend never settles after the abort", {
    timeout: 10_000,
  }, async () => {
    const store = await customStore({
      ...slowBackend(),
      putStream: () => never(),
    });
    const writes: Array<[string, (o: CallOptions) => Promise<unknown>]> = [
      ["put", (o) => store.put(enc("y"), o)],
      [
        "putStream",
        (o) => store.putStream(sha(enc("y")), new Blob([enc("y")]).stream(), { ...o, size: 1 }),
      ],
    ];
    for (const [name, call] of writes) {
      const controller = new AbortController();
      const reason = new Error(`aborted ${name}`);
      const pending = reasonOf(call({ signal: controller.signal }));
      await sleep(20);
      const started = Date.now();
      controller.abort(reason);
      assert.equal(await pending, reason, name);
      assert.ok(Date.now() - started < 2000, `${name} took ${Date.now() - started} ms`);
    }
  });

  it("a backend that reads options.signal gets the caller's signal", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const store = await customStore({
      ...oldStyle(),
      get: async (_hash, options) => {
        seen.push(options?.signal);
        return enc("x");
      },
    });
    const controller = new AbortController();
    await store.get(sha(enc("x")), { signal: controller.signal });
    assert.equal(seen[0], controller.signal);
  });

  it("a put that the store committed anyway succeeds", async () => {
    const committed: string[] = [];
    const store = await customStore({
      ...oldStyle(),
      put: async (hash) => {
        await sleep(50);
        committed.push(hash);
      },
    });
    const controller = new AbortController();
    const pending = store.put(enc("x"), { signal: controller.signal });
    controller.abort(new Error("late"));
    assert.equal(await pending, sha(enc("x")));
    assert.equal(committed.length, 1);
  });
});

describe("the idle timeout", () => {
  it("defaults to 30 seconds and reaches the adapter", async () => {
    assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 30_000);
    let seen: number | undefined;
    await customStore((context) => {
      seen = context.idleTimeoutMs;
      return oldStyle();
    });
    assert.equal(seen, 30_000);
  });

  it("rejects a bad idleTimeoutMs", async () => {
    for (const idleTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const error = await reasonOf(openBlobStore("custom://x/", { idleTimeoutMs }));
      assert.ok(isStoreError(error));
      assert.equal(error.kind, "invalid_input");
    }
  });

  const contextOf = async (
    fetchStub: typeof fetch,
    idleTimeoutMs = 200,
  ): Promise<AdapterContext> => {
    let context: AdapterContext | undefined;
    await customStore(
      (c) => {
        context = c;
        return oldStyle();
      },
      { fetch: fetchStub, idleTimeoutMs },
    );
    return context as AdapterContext;
  };

  it("fails a request that never gets a response", async () => {
    const context = await contextOf(() => never<Response>());
    const started = Date.now();
    const error = await reasonOf(context.fetch("https://h/"));
    assert.ok(isStoreError(error));
    assert.equal(error.kind, "unavailable");
    assert.equal(error.details.timeoutMs, 200);
    assert.ok(Date.now() - started < 1000);
  });

  it("does not cut off a body that keeps making progress", async () => {
    const context = await contextOf(async () => {
      let count = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(c) {
            await sleep(65);
            if (++count > 12) c.close();
            else c.enqueue(enc("ab"));
          },
        }),
        { status: 201, headers: { "x-a": "b" } },
      );
    });
    const response = await context.fetch("https://h/");
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("x-a"), "b");
    assert.equal((await response.text()).length, 24);
  });

  it("does not count the time the consumer is not reading", async () => {
    const context = await contextOf(async () => new Response("hello"));
    const response = await context.fetch("https://h/");
    await sleep(500);
    assert.equal(await response.text(), "hello");
  });

  it("fails a body read that stalls", async () => {
    const context = await contextOf(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(enc("a"));
            },
            pull: () => never(),
          }),
        ),
    );
    const response = await context.fetch("https://h/");
    const error = await reasonOf(response.text());
    assert.ok(isStoreError(error));
    assert.equal(error.kind, "unavailable");
    assert.equal(error.details.timeoutMs, 200);
  });

  it("passes on the reason of the caller's own signal", async () => {
    const context = await contextOf(() => never<Response>(), 5000);
    const controller = new AbortController();
    const reason = new Error("mine");
    const pending = reasonOf(context.fetch("https://h/", { signal: controller.signal }));
    controller.abort(reason);
    assert.equal(await pending, reason);
  });
});

describe("list iterators", () => {
  it("stay iterators for 1.x callers", async () => {
    const store = await openFile(await fresh());
    await store.put(enc("a"));
    const iterator = store.list?.() as AsyncIterableIterator<string>;
    assert.equal(typeof iterator.next, "function");
    assert.equal(typeof iterator.return, "function");
    assert.equal(iterator[Symbol.asyncIterator](), iterator);
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.equal((await iterator.next()).done, true);
    const entries = store.listEntries?.() as AsyncIterableIterator<unknown>;
    assert.equal((await entries.next()).done, false);
  });

  it("do not leave abort listeners behind", async () => {
    const store = await openFile(await fresh());
    await store.put(enc("a"));
    await store.put(enc("b"));
    const controller = new AbortController();
    const { signal } = controller;
    for (let i = 0; i < 3; i++) {
      for await (const _ of store.list?.({ signal }) ?? []) void _;
    }
    const early = store.list?.({ signal }) as AsyncIterableIterator<string>;
    await early.next();
    await early.return?.();
    const failing = store.list?.({ signal }) as AsyncIterableIterator<string>;
    await failing.next();
    await failing.throw?.(new Error("stop")).catch(() => {});
    assert.equal(getEventListeners(signal, "abort").length, 0);
  });
});
