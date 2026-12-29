import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { StoreRegistry } from "../src/blob-store.ts";
import { createR2Adapter } from "../src/blob-store-r2.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { r2Binding } from "./helpers/r2-binding.ts";
import { expectedHash } from "./helpers/store-fixture.ts";

const bytes = Uint8Array.from({ length: 10 }, (_, i) => i);
const hash = expectedHash(bytes);

function stalledStore() {
  async function* body() {
    yield bytes.subarray(0, 5);
    await new Promise<void>(() => {});
  }
  return new StoreRegistry({ builtIns: false })
    .registerAdapter({
      scheme: "stall",
      open: () => ({
        describe: async () => ({ identity: "stall", auth: "none" }),
        get: async () => bytes,
        has: async () => true,
        getStream: async () => ReadableStream.from(body()),
        getRange: async () => ({ start: 0, stream: ReadableStream.from(body()) }),
      }),
    })
    .open("stall://bucket");
}

// AbortSignal.timeout alone does not keep the test process alive.
async function rejectsPromptly(signal: AbortSignal, pending: Promise<unknown>) {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error("still reading after 1s")), 1000);
  try {
    await assert.rejects(
      Promise.race([pending, deadline.promise]),
      (error) => error === signal.reason,
    );
  } finally {
    clearTimeout(timer);
  }
}

test("getFile times out without leaving a target or temporary file", async (t) => {
  const store = await stalledStore();
  const dir = await tempDir("stalled-download");
  t.after(() => cleanup(dir));
  const signal = AbortSignal.timeout(100);
  await rejectsPromptly(signal, store.getFile(hash, join(dir, "out"), { signal }));
  assert.deepEqual(await readdir(dir), []);
});

test("custom range times out during the second read", async () => {
  const store = await stalledStore();
  const signal = AbortSignal.timeout(100);
  async function read() {
    const stream = await store.getRangeUnverified!(hash, { offset: 0 }, { signal });
    const reader = stream.getReader();
    assert.deepEqual((await reader.read()).value, bytes.subarray(0, 5));
    return reader.read();
  }
  await rejectsPromptly(signal, read());
});

test("R2 abort discards a flowing range", async (t) => {
  const bucket = await r2Binding(t);
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(createR2Adapter(bucket))
    .open("r2://label/flow");
  const key = await store.put(new Uint8Array(1_000_000));
  const controller = new AbortController();
  const { signal } = controller;
  const stream = await store.getRangeUnverified!(key, { offset: 1 }, { signal });
  controller.abort(new Error("stop"));
  await assert.rejects(stream.getReader().read(), (error) => error === signal.reason);
});

test("R2 abort ends a pending read part way through a range", async (t) => {
  const bucket = await r2Binding(t);
  const resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(
      createR2Adapter({
        head: (key) => bucket.head(key),
        put: (key, value, options) => bucket.put(key, value, options),
        delete: (key) => bucket.delete(key),
        list: (options) => bucket.list(options),
        async get(key, options) {
          const object = await bucket.get(key, options);
          if (!object || !options?.range) return object;
          const body = object.body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              async transform(chunk, controller) {
                controller.enqueue(chunk.subarray(0, 1));
                await resume.promise;
                controller.enqueue(chunk.subarray(1));
              },
            }),
          );
          return { ...object, body };
        },
      }),
    )
    .open("r2://label/pause");
  await store.put(bytes);
  const controller = new AbortController();
  const { signal } = controller;
  const stream = await store.getRangeUnverified!(hash, { offset: 1 }, { signal });
  const reader = stream.getReader();
  assert.deepEqual((await reader.read()).value, Uint8Array.of(1));
  const pending = reader.read();
  controller.abort(new Error("stop"));
  await rejectsPromptly(signal, pending);
});
