import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import { type BlobStore, openBlobStore } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { gsStub } from "./helpers/gs-stub.ts";

const uri = "gs://my-bucket/pre";
const serviceAccount = {
  kind: "serviceAccount" as const,
  projectId: "gs-tests",
  clientEmail: "test@example.invalid",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const credentialSources = [
  {
    name: "gs",
    async resolve() {
      return serviceAccount;
    },
  },
];
const planted = {
  contentType: "text/plain",
  storageClass: "NEARLINE",
  kmsKeyName: "projects/p/locations/l/keyRings/r/cryptoKeys/k",
};

async function setup(t: TestContext, bytes: Uint8Array) {
  const stub = await gsStub(t);
  const store = (await openBlobStore(uri, {
    adapters: [stub.adapter],
    credentialSources,
  })) as Required<BlobStore>;
  const hash = sha256Hex(bytes);
  await stub.place(hash, bytes, { ...planted, updated: new Date(Date.now() - 3600_000) });
  return { ...stub, store, hash, before: { ...stub.metadataOf(hash)! } };
}

const small = Buffer.from("refresh me");
// One byte over the size from which the store is asked before the bytes are sent.
const large = new Uint8Array(5 * 1024 * 1024 + 1).fill(7);

for (const [name, bytes] of [
  ["small", small],
  ["large (ask first)", large],
] as const) {
  test(`gs refresh keeps a held ${name} blob out of a sweep`, async (t) => {
    const { store, hash, stats, metadataOf, before } = await setup(t, bytes);
    const cutoff = Date.now() - 60_000;
    await store.put(bytes, { refresh: true });
    assert.equal(stats.patches, 1);
    assert.equal(stats.writes, 0);
    assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: cutoff }), {
      status: "kept",
      reason: "newer",
    });
    const after = metadataOf(hash)!;
    assert.equal(after.contentType, "text/plain");
    assert.equal(after.storageClass, "NEARLINE");
    assert.equal(after.kmsKeyName, planted.kmsKeyName);
    assert.equal(after.generation, before.generation);
  });

  test(`gs without refresh leaves a held ${name} blob to the sweep`, async (t) => {
    const { store, hash, stats } = await setup(t, bytes);
    const cutoff = Date.now() - 60_000;
    await store.put(bytes);
    assert.equal(stats.patches, 0);
    assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: cutoff }), {
      status: "removed",
    });
  });

  test(`gs refresh finding a ${name} blob gone uploads it again`, async (t) => {
    const { store, hash, stats, knobs, drop, has } = await setup(t, bytes).then((s) => ({
      ...s,
      has: s.store.has.bind(s.store),
    }));
    knobs.onBeforePatch = (h) => {
      knobs.onBeforePatch = undefined;
      drop(h);
    };
    await store.put(bytes, { refresh: true });
    assert.equal(stats.patches, 1);
    assert.equal(stats.writes, 1);
    assert.equal(await has(hash), true);
  });
}
