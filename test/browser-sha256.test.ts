import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createSha256, hashBlob, HASH_WORKER_SOURCE } from "../src/browser-sha256.ts";
import { seededBytes } from "./helpers/seeded-bytes.ts";

const ref = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("matches node:crypto for many lengths", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 1_000_003]) {
    const bytes = seededBytes(n, n + 1);
    const h = createSha256();
    h.update(bytes);
    assert.equal(h.digest(), ref(bytes), `length ${n}`);
  }
});

test("matches with uneven pieces", () => {
  const bytes = seededBytes(5000, 2);
  for (const step of [1, 7, 64, 100]) {
    const h = createSha256();
    for (let i = 0; i < bytes.length; i += step) h.update(bytes.subarray(i, i + step));
    assert.equal(h.digest(), ref(bytes), `step ${step}`);
  }
});

test("hashBlob hashes and reports progress", async () => {
  const bytes = seededBytes(10_500, 3);
  const seen: number[] = [];
  const hash = await hashBlob(new Blob([bytes]), {
    chunkSize: 1000,
    onProgress: (n) => seen.push(n),
  });
  assert.equal(hash, ref(bytes));
  assert.equal(seen.at(-1), bytes.length);
  assert.equal(seen.length, 11);
});

test("hashBlob rejects with the abort reason", async () => {
  const reason = new Error("stop");
  const controller = new AbortController();
  controller.abort(reason);
  await assert.rejects(
    hashBlob(new Blob([seededBytes(10, 4)]), { signal: controller.signal }),
    reason,
  );
});

function fakeWorker() {
  const messages: { type?: string; loaded?: number; hash?: string }[] = [];
  const self: { onmessage: ((e: { data: unknown }) => unknown) | null } = { onmessage: null };
  new Function("self", "postMessage", HASH_WORKER_SOURCE)(self, (m: (typeof messages)[number]) =>
    messages.push(m),
  );
  // It announces itself once it runs, so the page can tell a refused load from a failure.
  assert.deepEqual(messages.splice(0), [{ type: "ready" }]);
  return { messages, send: (data: unknown) => self.onmessage?.({ data }) };
}

test("worker source handles the file protocol", async () => {
  const bytes = seededBytes(3_000_000, 5);
  const { messages, send } = fakeWorker();
  await send({ type: "file", file: new Blob([bytes]), chunkSize: 1024 * 1024 });
  assert.deepEqual(
    messages.map((m) => m.type),
    ["progress", "progress", "progress", "done"],
  );
  assert.equal(messages[2]?.loaded, bytes.length);
  assert.equal(messages[3]?.hash, ref(bytes));
});

test("worker source handles the chunk protocol", async () => {
  const bytes = seededBytes(300_000, 6);
  const { messages, send } = fakeWorker();
  for (let i = 0; i < bytes.length; i += 70_000)
    await send({ type: "chunk", bytes: bytes.subarray(i, i + 70_000) });
  assert.equal(messages.length, 0);
  await send({ type: "end" });
  assert.deepEqual(messages, [{ type: "done", hash: ref(bytes) }]);
});

test("worker reports errors", async () => {
  const { messages, send } = fakeWorker();
  await send({
    type: "file",
    file: {
      size: 5,
      slice: () => {
        throw new Error("boom");
      },
    },
    chunkSize: 10,
  });
  assert.deepEqual(messages, [{ type: "error", message: "boom" }]);
});

test("throughput", (t) => {
  const bytes = seededBytes(64 * 1024 * 1024, 7);
  const start = performance.now();
  const h = createSha256();
  h.update(bytes);
  const hash = h.digest();
  const seconds = (performance.now() - start) / 1000;
  assert.equal(hash, ref(bytes));
  t.diagnostic(`${(64 / seconds).toFixed(1)} MB/s`);
});
