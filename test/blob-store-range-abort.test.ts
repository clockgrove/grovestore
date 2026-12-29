import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { openBlobStore } from "../src/blob-store.ts";

test("memory abort discards the queued range", async () => {
  const store = await openBlobStore("memory:");
  const hash = await store.put(new Uint8Array(1_000_000));
  const controller = new AbortController();
  const { signal } = controller;
  const stream = await store.getRangeUnverified!(hash, { offset: 1 }, { signal });
  controller.abort(new Error("stop"));
  await assert.rejects(stream.getReader().read(), (error) => error === signal.reason);
  assert.equal(getEventListeners(signal, "abort").length, 0);
});

test("completed range returns the requested bytes and releases its abort listener", async () => {
  const store = await openBlobStore("memory:");
  const hash = await store.put(Uint8Array.of(1, 2, 3, 4));
  const { signal } = new AbortController();
  for (const length of [2, undefined]) {
    const stream = await store.getRangeUnverified!(hash, { offset: 1, length }, { signal });
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    assert.deepEqual(bytes, length ? Uint8Array.of(2, 3) : Uint8Array.of(2, 3, 4));
    assert.equal(getEventListeners(signal, "abort").length, 0);
  }
});
