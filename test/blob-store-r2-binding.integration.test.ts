import assert from "node:assert/strict";
import { after, before, mock, test } from "node:test";
import { Miniflare } from "miniflare";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { createR2Adapter, type R2BucketBinding } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";
import { expectedHash as sha } from "./helpers/store-fixture.ts";

let mf: Miniflare;
let bucket: R2BucketBinding;

before(async () => {
  mf = new Miniflare({
    telemetry: { enabled: false },
    cf: false,
    enableDevRegistry: false,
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

test("r2 binding: a removal in progress holds writers off, and no write replaces a marker", async () => {
  const store = await open(bucket, "r2://label/marked");
  const bytes = text("written after a removal");
  const hash = sha(bytes);
  const key = `marked/sha256/${hash}`;

  await bucket.put(key, new Uint8Array(16), { customMetadata: MARKER });
  assert.equal(await store.has(hash), false);
  assert.equal(await store.remove?.(hash), false);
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

  const other = text("finds an old marker");
  const otherHash = sha(other);
  const otherKey = `marked/sha256/${otherHash}`;
  await bucket.put(otherKey, new Uint8Array(16), { customMetadata: MARKER });
  const realNow = Date.now.bind(Date);
  let offset = 20_000;
  const clock = mock.method(Date, "now", () => realNow() + (offset += 5_000));
  try {
    await assert.rejects(store.put(other), {
      kind: "unavailable",
      message:
        /named files.*files\.sweep.*Without names, do not sweep.*exclusive access.*grovestore-removing="1".*deleting that key/,
    });
  } finally {
    clock.mock.restore();
  }
  assert.equal((await bucket.head(otherKey))?.customMetadata?.["grovestore-removing"], "1");
  await bucket.delete(otherKey);
  assert.equal(await store.put(other), otherHash);
  const all: string[] = [];
  for await (const entry of store.list?.() ?? []) all.push(entry);
  assert.deepEqual(all, [hash, otherHash].sort());
});

async function collect<T>(items: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

async function strandedMarker(prefix: string) {
  const store = await open(bucket, `r2://label/${prefix}`);
  const bytes = text(prefix);
  const hash = sha(bytes);
  const key = `${prefix}/sha256/${hash}`;
  const marker = await bucket.put(key, new Uint8Array(16), { customMetadata: MARKER });
  assert.ok(marker);
  const finding = {
    kind: "unused",
    hash,
    size: 16,
    writtenAt: marker.uploaded,
    removalMarker: true,
  };
  return { store, files: openFiles(store), key, bytes, hash, marker, finding };
}

test("r2 binding: sweep clears a stranded removal marker and permits a new write", async (t) => {
  const { store, files, key, bytes, hash, marker, finding } = await strandedMarker("recover");
  t.mock.method(Date, "now", () => marker.uploaded.getTime() + 1001);
  assert.deepEqual(await collect(files.sweep({ delete: true, keepWrittenWithinMs: 1000 })), [
    { ...finding, deleted: true },
  ]);
  assert.equal(await bucket.head(key), null);
  assert.equal(await store.put(bytes), hash);
  assert.deepEqual(await store.get(hash), bytes);
});

test("r2 binding: sweep keeps a recent removal marker", async (t) => {
  const { files, key, marker } = await strandedMarker("recent");
  t.mock.method(Date, "now", () => marker.uploaded.getTime() + 999);
  assert.deepEqual(await collect(files.sweep({ delete: true, keepWrittenWithinMs: 1000 })), []);
  assert.equal((await bucket.head(key))?.version, marker.version);
});

test("r2 binding: sweep reports an old removal marker without changing it", async (t) => {
  const { store, files, key, marker, finding } = await strandedMarker("report");
  t.mock.method(Date, "now", () => marker.uploaded.getTime() + 86_400_001);
  assert.ok(store.listEntries);
  assert.deepEqual(await collect(store.listEntries()), []);
  assert.deepEqual(await collect(files.sweep()), [{ ...finding, deleted: false }]);
  assert.equal((await bucket.head(key))?.version, marker.version);
});

test("r2 binding: sweep rechecks a listed marker before deleting", async () => {
  const { store, files, key, bytes, hash, finding } = await strandedMarker("replaced");
  const findings = await collect(
    files.sweep({
      delete: true,
      keepWrittenWithinMs: 0,
      async keep() {
        await bucket.delete(key);
        await store.put(bytes);
        return false;
      },
    }),
  );
  assert.deepEqual(findings, [{ ...finding, deleted: false }]);
  assert.deepEqual(await store.get(hash), bytes);
});

test("r2 binding: a stalled removeIf delete never takes a blob written after its check", async () => {
  const bytes = text("stored while a removal stalled");
  const hash = sha(bytes);
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const wrapped: R2BucketBinding = {
    head: (k) => bucket.head(k),
    get: (k, options) => bucket.get(k, options),
    delete: async (k) => {
      reach();
      await released;
      await bucket.delete(k);
    },
    list: (options) => bucket.list(options),
    put: (k, value, options) => bucket.put(k, value, options),
  };
  const store = await open(wrapped, "r2://label/stall");
  assert.ok(store.removeIf);
  await store.put(bytes);
  const removing = store.removeIf(hash, { notWrittenAfter: Date.now() + 10_000 });
  await reached;
  // The delete stalls while the clock runs well past any marker age; a write must not take the key meanwhile.
  const realNow = Date.now.bind(Date);
  let offset = 20_000;
  const clock = mock.method(Date, "now", () => realNow() + (offset += 5_000));
  let stored = false;
  try {
    await store.put(bytes);
    stored = true;
  } catch (error) {
    assert.equal((error as { kind?: string }).kind, "unavailable");
  } finally {
    clock.mock.restore();
  }
  release();
  assert.deepEqual(await removing, { status: "removed" });
  assert.equal(stored, false, "no write stored its blob over the removal marker");
  assert.equal(await store.has(hash), false);
  assert.equal(await store.put(bytes), hash);
  assert.deepEqual(await store.get(hash), bytes);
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

test("r2 binding: named files saved through the binding use the s3 layout, and a cut listing fails", async () => {
  const files = openFiles(await open(bucket, "r2://label/named"));
  const entry = await files.put("text", { name: "a.txt" });
  const [name, tid] = [entry.id.slice(27), entry.id.slice(0, 26)];
  assert.ok(await bucket.head(`named/metadata/names/${name}/@/${tid}`));
  const cut: R2BucketBinding = {
    head: (key) => bucket.head(key),
    get: (key, options) => bucket.get(key, options),
    delete: (key) => bucket.delete(key),
    put: (key, value, options) => bucket.put(key, value, options),
    list: async (options) => ({ objects: (await bucket.list(options)).objects, truncated: true }),
  };
  const broken = openFiles(await open(cut, "r2://label/named"));
  await assert.rejects(
    async () => {
      for await (const _ of broken.byName("a.txt"));
    },
    { kind: "unavailable" },
  );
});
