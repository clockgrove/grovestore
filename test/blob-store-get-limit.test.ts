import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { openBlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { sha256Hex } from "../src/sha256.ts";

const unsupported = (hash: string, max: number) => (e: unknown) =>
  e instanceof StoreError &&
  e.kind === "unsupported" &&
  e.details?.operation === "get" &&
  e.details?.hash === hash &&
  e.details?.maxGetBytes === max;

async function fileStore(maxGetBytes?: number) {
  const dir = await mkdtemp(join(tmpdir(), "get-limit-"));
  const store = await openBlobStore(pathToFileURL(dir).href, {
    ...(maxGetBytes === undefined ? {} : { maxGetBytes }),
  });
  return { dir, store };
}

function httpsStore(maxGetBytes: number | undefined, headers: Record<string, string>) {
  const chunk = new Uint8Array(1000).fill(7);
  const hash = sha256Hex(chunk);
  const state = { pulled: 0, cancelled: false };
  const stub = (async () => {
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (state.pulled >= 1000) return controller.close();
          state.pulled += 1;
          controller.enqueue(chunk);
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body, { status: 200, headers });
  }) as typeof fetch;
  const registry = new StoreRegistry({
    builtIns: false,
    fetch: stub,
    ...(maxGetBytes === undefined ? {} : { maxGetBytes }),
  }).registerAdapter(httpsAdapter);
  return { state, hash, registry };
}

describe("maxGetBytes", () => {
  it("rejects values that are not positive safe integers", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
      const check = (e: unknown) => e instanceof StoreError && e.kind === "invalid_input";
      assert.throws(() => new StoreRegistry({ maxGetBytes: bad as number }), check);
      await assert.rejects(openBlobStore("file:///tmp/x", { maxGetBytes: bad as number }), check);
    }
  });

  it("returns a blob within the limit and refuses a larger one on a file store", async () => {
    const { dir, store } = await fileStore(8);
    try {
      const small = new Uint8Array([1, 2, 3]);
      const big = new Uint8Array(9).fill(5);
      const smallHash = await store.put(small);
      const bigHash = await store.put(big);
      assert.deepEqual(await store.get(smallHash), small);
      await assert.rejects(store.get(bigHash), unsupported(bigHash, 8));
      const reader = (await store.getStream(bigHash)).getReader();
      let size = 0;
      for (let n = await reader.read(); !n.done; n = await reader.read()) size += n.value.length;
      assert.equal(size, 9);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stops reading an https body that has no Content-Length", async () => {
    const { state, hash, registry } = httpsStore(5000, {});
    const store = await registry.open("https://host.example.test/");
    await assert.rejects(store.get(hash), unsupported(hash, 5000));
    assert.ok(state.cancelled);
    assert.ok(state.pulled < 100, `pulled ${state.pulled}`);
  });

  it("fails an https host whose Content-Length is over the limit before reading the body", async () => {
    const { state, hash, registry } = httpsStore(5000, { "content-length": "1000000" });
    const store = await registry.open("https://host.example.test/");
    await assert.rejects(store.get(hash), unsupported(hash, 5000));
    assert.ok(state.cancelled);
    // A Response may pull one chunk when it is built; the store reads none of the body.
    assert.ok(state.pulled <= 1, `pulled ${state.pulled}`);
  });

  it("is a hash_mismatch when a capped read gets the wrong bytes", async () => {
    const { state, registry } = httpsStore(5_000_000, {});
    const store = await registry.open("https://host.example.test/");
    const wrong = "0".repeat(64);
    await assert.rejects(
      store.get(wrong),
      (e) => e instanceof StoreError && e.kind === "hash_mismatch" && e.details?.hash === wrong,
    );
    assert.equal(state.pulled, 1000);
  });

  it("reads a large blob as before when no limit is set", async () => {
    const { dir, store } = await fileStore();
    try {
      const big = new Uint8Array(100_000).fill(3);
      assert.deepEqual(await store.get(await store.put(big)), big);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const { hash, registry } = httpsStore(undefined, { "content-length": "1000000" });
    const https = await registry.open("https://host.example.test/");
    await assert.rejects(
      https.get(hash),
      (e) => e instanceof StoreError && e.kind !== "unsupported",
    );
  });
});
