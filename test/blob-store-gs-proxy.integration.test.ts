import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { openBlobStore } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { tunnel } from "./helpers/gs-proxy.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { googleAccount, googleSource } from "./helpers/store-fixture.ts";

const credentialSources = [googleSource(googleAccount())];
const idleTimeoutMs = 500;

async function setup(t: TestContext, onStall?: () => void) {
  const { adapter } = await gsStub(t);
  const seen = await tunnel(t, onStall);
  const store = await openBlobStore("gs://my-bucket/pre", {
    adapters: [adapter],
    credentialSources,
    idleTimeoutMs,
  });
  return { store, seen };
}

test("gs putFile times out when the proxy stops reading a 4 MiB upload", async (t) => {
  let stalledAt = 0;
  const { store } = await setup(t, () => {
    stalledAt = performance.now();
  });
  const dir = await tempDir("gs-proxy");
  t.after(() => cleanup(dir));
  const path = join(dir, "input");
  await writeFile(path, Buffer.alloc(4 * 1024 * 1024));
  await assert.rejects(store.putFile(path, { signal: AbortSignal.timeout(5000) }), {
    kind: "unavailable",
    details: { timeoutMs: idleTimeoutMs },
  });
  assert.ok(stalledAt > 0);
  assert.ok(performance.now() - stalledAt < 3000);
});

test("gs putStream through a proxy allows a slow caller between parts", async (t) => {
  const { store, seen } = await setup(t);
  const bytes = Buffer.alloc(4 * 1024 * 1024 + 2, 1);
  const hash = sha256Hex(bytes);
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(bytes.subarray(0, -1));
      },
      async pull(controller) {
        await sleep(2 * idleTimeoutMs);
        controller.enqueue(bytes.subarray(-1));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  assert.equal(await store.putStream(hash, body, { size: bytes.length }), hash);
  assert.ok(seen.length > 0);
  assert.ok(bytes.equals(await store.get(hash)));
});

test("gs remove through a proxy succeeds on a 204 response", async (t) => {
  const { store, seen } = await setup(t);
  const hash = await store.put(Buffer.from("remove through proxy"));
  assert.ok(store.remove);
  assert.equal(await store.remove(hash), true);
  assert.ok(seen.length > 0);
  assert.equal(await store.has(hash), false);
});
