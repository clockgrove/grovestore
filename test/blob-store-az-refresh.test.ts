import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { CredentialAnswer } from "../src/blob-store.ts";
import { openBlobStore } from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { azStub } from "./helpers/az-stub.ts";

const key: CredentialAnswer = {
  kind: "accountKey",
  accountKey: Buffer.alloc(32, 42).toString("base64"),
  identity: "alice",
};
const open = (stub: Awaited<ReturnType<typeof azStub>>) =>
  openBlobStore("az://account/container/pre", {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: [
      {
        name: "test",
        async resolve() {
          return key;
        },
      },
    ],
  });
const hashOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const extra = () => ({
  metadata: { owner: "bob" },
  contentType: "text/plain",
  tier: "Cool",
  modified: new Date(Date.now() - 3600_000),
});

for (const [name, size] of [
  ["a small blob", 100],
  ["a blob above one block", 4 * 1024 * 1024 + 10],
] as const) {
  test(`az put with refresh keeps ${name} through a sweep and leaves its properties`, async (t) => {
    const stub = await azStub(t);
    const store = await open(stub);
    const bytes = new Uint8Array(size).fill(7);
    const hash = hashOf(bytes);
    await stub.place(hash, bytes, extra());
    const cutoff = Date.now() - 60_000;
    await store.put(bytes, { refresh: true });
    assert.deepEqual(await store.removeIf!(hash, { notWrittenAfter: cutoff }), {
      status: "kept",
      reason: "newer",
    });
    const kept = stub.inspect(hash);
    assert.equal(kept.exists, true);
    assert.equal(kept.contentType, "text/plain");
    assert.deepEqual(kept.metadata, { owner: "bob" });
    assert.equal(kept.tier, "Cool");
    assert.equal(stub.state.metadataCalls, 1);
    assert.equal(stub.state.commits, 0);
  });
}

test("az put without refresh makes no metadata call and the sweep removes the blob", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = new Uint8Array(100).fill(7);
  const hash = hashOf(bytes);
  await stub.place(hash, bytes, extra());
  await store.put(bytes);
  assert.equal(stub.state.metadataCalls, 0);
  assert.deepEqual(await store.removeIf!(hash, { notWrittenAfter: Date.now() - 60_000 }), {
    status: "removed",
  });
});

test("az put with refresh writes the blob again when a sweep deleted it meanwhile", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = new Uint8Array(100).fill(7);
  const hash = hashOf(bytes);
  await stub.place(hash, bytes, extra());
  stub.state.onMetadata = () => {
    stub.state.onMetadata = undefined;
    stub.drop(hash);
  };
  await store.put(bytes, { refresh: true });
  assert.equal(stub.state.metadataCalls, 1);
  assert.equal(stub.state.commits, 1);
  assert.deepEqual(await store.get(hash), bytes);
});
