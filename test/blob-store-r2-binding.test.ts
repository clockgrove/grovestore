import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, mock, test } from "node:test";
import { Miniflare } from "miniflare";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { createR2Adapter, type R2BucketBinding } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

let mf: Miniflare;
let bucket: R2BucketBinding;

before(async () => {
  mf = new Miniflare({
    telemetry: { enabled: false },
    cf: false,
    workers: [
      {
        config: {
          name: "r2-binding",
          compatibilityDate: "2026-01-01",
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm",
                contents: "export default {fetch(){return new Response('')}}",
              },
            },
          },
          env: { BUCKET: { type: "r2" } },
        },
      },
    ],
  });
  bucket = (await mf.getR2Bucket("BUCKET")) as unknown as R2BucketBinding;
});

after(async () => {
  await mf.dispose();
});

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (s: string) => new TextEncoder().encode(s);
const streamOf = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
const MARKER = { "grovestore-removing": "1" };

const open = (binding: R2BucketBinding, uri: string) =>
  new StoreRegistry({ builtIns: false }).registerAdapter(createR2Adapter(binding)).open(uri);

test("r2 binding: the store suite passes over Miniflare's R2", async () => {
  const report = await runStoreSuite({
    adapter: createR2Adapter(bucket),
    uri: "r2://suite/run",
    place: async (hash, bytes) => {
      await bucket.put(`run/sha256/${hash}`, bytes);
    },
  });
  const failed = report.checks.filter((check) => check.status === "failed");
  assert.ok(report.passed, JSON.stringify(failed, null, 2));
});

test("r2 binding: every write is create-only", async () => {
  const puts: { key: string; options: Parameters<R2BucketBinding["put"]>[2] }[] = [];
  const wrapped: R2BucketBinding = {
    head: (key) => bucket.head(key),
    get: (key, options) => bucket.get(key, options),
    delete: (key) => bucket.delete(key),
    list: (options) => bucket.list(options),
    put: (key, value, options) => {
      puts.push({ key, options });
      return bucket.put(key, value, options);
    },
  };
  const store = await open(wrapped, "r2://label/create-only");
  const bytes = text("create only bytes");
  const streamed = text("create only streamed bytes");
  const hash = await store.put(bytes);
  const streamedHash = sha(streamed);
  await store.putStream(streamedHash, streamOf(streamed), { size: streamed.length });
  await store.put(bytes);
  assert.equal(puts.length, 3);
  for (const { options } of puts) assert.equal(options?.onlyIf?.etagDoesNotMatch, "*");
  assert.deepEqual(await store.get(hash), bytes);
  assert.deepEqual(await store.get(streamedHash), streamed);
});

test("r2 binding: removeIf keeps a blob rewritten after its check", async () => {
  const bytes = text("rewritten after the check");
  const hash = sha(bytes);
  const key = `rm/sha256/${hash}`;
  let rewrite = false;
  const wrapped: R2BucketBinding = {
    head: async (k) => {
      const object = await bucket.head(k);
      if (rewrite) {
        rewrite = false;
        await sleep(5);
        await bucket.put(k, bytes);
      }
      return object;
    },
    get: (k, options) => bucket.get(k, options),
    delete: (k) => bucket.delete(k),
    list: (options) => bucket.list(options),
    put: (k, value, options) => bucket.put(k, value, options),
  };
  const store = await open(wrapped, "r2://label/rm");
  assert.ok(store.removeIf);
  await store.put(bytes);
  await sleep(5);
  rewrite = true;
  const kept = await store.removeIf(hash, { notWrittenAfter: Date.now() + 10_000 });
  assert.deepEqual(kept, { status: "kept", reason: "changed" });
  assert.ok(await store.has(hash));
  assert.deepEqual(await store.get(hash), bytes);

  const removed = await store.removeIf(hash, { notWrittenAfter: Date.now() + 10_000 });
  assert.deepEqual(removed, { status: "removed" });
  assert.equal(await store.has(hash), false);
  assert.equal(await bucket.head(key), null);
});

test("r2 binding: a removal in progress holds writers off, and a stale one gives way", async () => {
  const store = await open(bucket, "r2://label/marked");
  const bytes = text("written after a removal");
  const hash = sha(bytes);
  const key = `marked/sha256/${hash}`;

  await bucket.put(key, new Uint8Array(16), { customMetadata: MARKER });
  assert.equal(await store.has(hash), false);
  const listed: string[] = [];
  for await (const entry of store.list?.() ?? []) listed.push(entry);
  assert.deepEqual(listed, []);
  const started = Date.now();
  const writing = store.put(bytes);
  await sleep(200);
  await bucket.delete(key);
  assert.equal(await writing, hash);
  assert.ok(Date.now() - started >= 200);
  assert.deepEqual(await store.get(hash), bytes);

  const other = text("replaces a stale marker");
  const otherHash = sha(other);
  const otherKey = `marked/sha256/${otherHash}`;
  await bucket.put(otherKey, new Uint8Array(16), { customMetadata: MARKER });
  const realNow = Date.now.bind(Date);
  const clock = mock.method(Date, "now", () => realNow() + 20_000);
  try {
    await store.put(other);
  } finally {
    clock.mock.restore();
  }
  assert.deepEqual(await store.get(otherHash), other);
  assert.equal((await bucket.head(otherKey))?.customMetadata?.["grovestore-removing"], undefined);
  const all: string[] = [];
  for await (const entry of store.list?.() ?? []) all.push(entry);
  assert.deepEqual(all, [hash, otherHash].sort());
});

const keySource: CredentialSource = {
  name: "keys",
  resolve: async () => ({
    kind: "key",
    id: "AKIASTUBKEYID0123456",
    secret: "stub/Secret+Key/0123456789",
  }),
};

const openS3 = async (stub: ReturnType<typeof createS3Stub>) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource(keySource)
    .open("s3://bucket/pre/fix?endpoint=https://acct.r2.cloudflarestorage.com&region=auto");

test("r2 binding: a blob written through the binding reads through an s3 store on the same keys", async () => {
  const store = await open(bucket, "r2://label/pre/fix");
  const bytes = text("from the binding to s3");
  const hash = await store.put(bytes);
  const key = `pre/fix/sha256/${hash}`;
  const stub = createS3Stub("r2");
  const object = await bucket.get(key);
  assert.ok(object);
  stub.plant(key, new Uint8Array(await new Response(object.body).arrayBuffer()));
  const s3 = await openS3(stub);
  assert.deepEqual(await s3.get(hash), bytes);
  assert.ok(await s3.has(hash));
});

test("r2 binding: a blob written through an s3 store reads through the binding on the same keys", async () => {
  const stub = createS3Stub("r2");
  const s3 = await openS3(stub);
  const bytes = text("from s3 to the binding");
  const hash = await s3.put(bytes);
  const key = `pre/fix/sha256/${hash}`;
  assert.ok(stub.objects.has(key));
  const planted = stub.objects.get(key);
  assert.ok(planted);
  await bucket.put(key, planted.bytes);
  const store = await open(bucket, "r2://label/pre/fix");
  assert.deepEqual(await store.get(hash), bytes);
  assert.ok(await store.has(hash));
});
