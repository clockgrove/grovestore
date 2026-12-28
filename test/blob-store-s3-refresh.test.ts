import assert from "node:assert/strict";
import { test } from "node:test";
import { type BlobStore, type StoreBackend, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { openBlobStore, openFiles, syncStores } from "../src/index.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { expectedHash as sha, uploadBytes as data } from "./helpers/store-fixture.ts";
import { createS3Stub, type S3Profile, type S3Stub } from "./helpers/s3-stub.ts";

const PROFILES: S3Profile[] = ["aws", "r2"];
const MIB = 1024 * 1024;
const HOUR = 3600 * 1000;

const objectKey = (hash: string) => `pre/fix/sha256/${hash}`;

async function open(
  profile: S3Profile,
  conditionalWrites = true,
  limits: { copyMaxBytes?: number; copyPartBytes?: number } = {},
): Promise<{ stub: S3Stub; store: BlobStore; backend: StoreBackend }> {
  const stub = createS3Stub(profile);
  const adapter = createS3Adapter({ requestHandler: stub, ...limits });
  let backend: StoreBackend | undefined;
  const registry = new StoreRegistry({ builtIns: false })
    .registerAdapter({
      scheme: adapter.scheme,
      async open(uri, context) {
        backend = await adapter.open(uri, context);
        return backend;
      },
    })
    .registerCredentialSource({
      name: "keys",
      resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
    });
  const base =
    profile === "aws"
      ? "s3://bucket/pre/fix?"
      : "s3://bucket/pre/fix?endpoint=https://acct.r2.cloudflarestorage.com&region=auto&";
  const store = await registry.open(`${base}conditionalWrites=${conditionalWrites}`);
  assert.ok(backend);
  return { stub, store, backend };
}

const attributes = {
  contentType: "application/x-grove",
  metadata: { owner: "grove" },
  storageClass: "STANDARD_IA",
  sse: "aws:kms",
  kmsKeyId: "key-id-1",
};

function plantOld(stub: S3Stub, bytes: Uint8Array): { hash: string; cutoff: number } {
  const hash = sha(bytes);
  stub.plant(objectKey(hash), bytes, { ...attributes, modified: new Date(Date.now() - HOUR) });
  return { hash, cutoff: Date.now() - 60_000 };
}

async function assertRefreshed(store: BlobStore, stub: S3Stub, hash: string, cutoff: number) {
  assert.ok(store.removeIf);
  assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: cutoff }), {
    status: "kept",
    reason: "newer",
  });
  assert.equal(await store.has(hash), true);
  const object = stub.objects.get(objectKey(hash));
  assert.ok(object);
  assert.equal(object.contentType, attributes.contentType);
  assert.deepEqual(object.metadata, attributes.metadata);
  assert.equal(object.storageClass, attributes.storageClass);
  assert.equal(object.sse, attributes.sse);
  assert.equal(object.kmsKeyId, attributes.kmsKeyId);
}

for (const profile of PROFILES) {
  for (const conditionalWrites of [true, false]) {
    const mode = `${profile}, conditionalWrites=${conditionalWrites}`;

    test(`put with refresh renews a held blob and keeps its attributes (${mode})`, async () => {
      const { store, stub } = await open(profile, conditionalWrites);
      const bytes = data(64, 1);
      const { hash, cutoff } = plantOld(stub, bytes);
      assert.equal(await store.put(bytes, { refresh: true }), hash);
      assert.equal(stub.calls("CopyObject").length, 1);
      const copy = stub.calls("CopyObject")[0];
      assert.equal(copy?.headers["x-amz-copy-source"], `bucket/pre/fix/sha256/${hash}`);
      await assertRefreshed(store, stub, hash, cutoff);
    });

    test(`put without refresh sends no CopyObject and the sweep removes the blob (${mode})`, async () => {
      const { store, stub } = await open(profile, conditionalWrites);
      const bytes = data(64, 2);
      const { hash, cutoff } = plantOld(stub, bytes);
      await store.put(bytes);
      assert.equal(stub.calls("CopyObject").length, 0);
      assert.ok(store.removeIf);
      assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: cutoff }), {
        status: "removed",
      });
    });
  }

  test(`a refresh of a new blob writes it and copies nothing (${profile})`, async () => {
    const { store, stub } = await open(profile);
    await store.put(data(64, 3), { refresh: true });
    assert.equal(stub.calls("CopyObject").length, 0);
  });

  test(`the large path refreshes a held blob through putStream (${profile})`, async () => {
    const { store, stub } = await open(profile);
    const bytes = data(6 * MIB, 4);
    const { hash, cutoff } = plantOld(stub, bytes);
    await store.putStream(hash, new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(), {
      size: bytes.length,
      refresh: true,
    });
    assert.equal(stub.calls("HeadObject").length >= 2, true);
    assert.equal(stub.calls("CompleteMultipartUpload").length, 0);
    assert.equal(stub.calls("CopyObject").length, 1);
    await assertRefreshed(store, stub, hash, cutoff);
  });

  test(`a copy that finds the object gone uploads it again once (${profile})`, async () => {
    const { store, stub } = await open(profile);
    const bytes = data(64, 5);
    const { hash } = plantOld(stub, bytes);
    const handle = stub.handle.bind(stub);
    let swept = false;
    stub.handle = (request, options) => {
      // a sweep deletes the object between the HEAD and the copy
      if (
        !swept &&
        Object.keys(request.headers).some((n) => n.toLowerCase() === "x-amz-copy-source")
      ) {
        swept = true;
        stub.objects.delete(objectKey(hash));
      }
      return handle(request, options);
    };
    await store.put(bytes, { refresh: true });
    assert.equal(stub.calls("CopyObject").length, 1);
    assert.equal(stub.calls("PutObject").length, 2);
    assert.deepEqual(await store.get(hash), bytes);
  });

  test(`an object deleted twice during a refresh fails unavailable (${profile})`, async () => {
    const { store, stub } = await open(profile);
    const bytes = data(64, 6);
    plantOld(stub, bytes);
    stub.script("CopyObject", { status: 404, code: "NoSuchKey" });
    stub.script("CopyObject", { status: 404, code: "NoSuchKey" });
    // The second upload finds the (re-planted) object held only if it is still there: keep it there.
    stub.script("PutObject", { status: 412, code: "PreconditionFailed" });
    await assert.rejects(
      store.put(bytes, { refresh: true }),
      (error) => error instanceof StoreError && error.kind === "unavailable",
    );
    assert.equal(stub.calls("CopyObject").length, 2);
  });

  for (const method of ["putStream", "resumable completion"]) {
    test(`${method} renews a held 6 GiB blob (${profile})`, async () => {
      const { store, stub, backend } = await open(profile);
      const gib = 1024 ** 3;
      const size = 6 * gib;
      const bytes = data(64, 7);
      const { hash, cutoff } = plantOld(stub, bytes);
      // Model the size at the SDK boundary. The core would verify all 6 GiB.
      const handle = stub.handle.bind(stub);
      stub.handle = async (request, options) => {
        const answer = await handle(request, options);
        if (request.method === "HEAD") answer.response.headers["content-length"] = String(size);
        return answer;
      };
      if (method === "putStream") {
        assert.ok(backend.putStream);
        const source = () => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
        assert.equal(await backend.putStream(hash, source, { size, refresh: true }), "held");
      } else {
        assert.ok(backend.parts);
        const id = await backend.parts.begin(hash, size);
        const parts = [
          { number: 1, size: 3 * gib },
          { number: 2, size: 3 * gib },
        ];
        assert.equal(await backend.parts.complete(hash, id, parts, { refresh: true }), "held");
        assert.equal(stub.calls("AbortMultipartUpload").length, 1);
      }
      assert.equal(stub.calls("CopyObject").length, 0);
      assert.deepEqual(
        stub.calls("UploadPartCopy").map((part) => part.headers["x-amz-copy-source-range"]),
        Array.from({ length: 6 }, (_, i) => `bytes=${i * gib}-${(i + 1) * gib - 1}`),
      );
      await assertRefreshed(store, stub, hash, cutoff);
    });
  }
}

for (const method of ["files.put", "putStream"]) {
  test(`${method} refreshes a held blob above the single-copy limit`, async () => {
    const { store, stub } = await open("aws", true, { copyMaxBytes: 10, copyPartBytes: 8 });
    const bytes = data(17, 7);
    const { hash, cutoff } = plantOld(stub, bytes);
    if (method === "files.put") {
      assert.equal((await openFiles(store).put(bytes)).hash, hash);
    } else {
      const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
      assert.equal(
        await store.putStream(hash, stream, { size: bytes.length, refresh: true }),
        hash,
      );
    }
    assert.equal(stub.calls("UploadPartCopy").length, 3);
    await assertRefreshed(store, stub, hash, cutoff);
  });
}

for (const compress of [false, true]) {
  test(`files.put refreshes held ${compress ? "gzip" : "plain"} bytes on S3`, async () => {
    const { store, stub } = await open("aws");
    const files = openFiles(store);
    const body = "repeated text".repeat(512);
    const old = await files.put(body, { compress });
    assert.equal(old.encoding, compress ? "gzip" : undefined);
    await files.remove(old.id);
    const { cutoff } = plantOld(stub, await store.get(old.hash));
    const entry = await files.put(body, { compress });
    assert.equal(entry.hash, old.hash);
    await assertRefreshed(store, stub, entry.hash, cutoff);
    assert.equal(await new Response(await files.read(entry.id)).text(), body);
  });
}

test("syncStores refreshes a planned copy that S3 already holds", async () => {
  const { store, stub } = await open("aws");
  const source = await openBlobStore("memory:");
  const bytes = data(64, 9);
  const entry = await openFiles(source).put(bytes);
  const { cutoff } = plantOld(stub, bytes);
  const has = store.has;
  store.has = async () => false;
  const { plan } = await syncStores(source, store);
  assert.deepEqual(plan.copyFiles, [entry.hash]);
  store.has = has;
  await assertRefreshed(store, stub, entry.hash, cutoff);
});

for (const profile of PROFILES) {
  test(`syncStores renews a held multipart object (${profile})`, async () => {
    const { store, stub } = await open(profile, true, { copyMaxBytes: 10, copyPartBytes: 8 });
    const source = await openBlobStore("memory:");
    const bytes = data(17, 8);
    const entry = await openFiles(source).put(bytes);
    const { cutoff } = plantOld(stub, bytes);
    const etag = stub.objects.get(objectKey(entry.hash))?.etag;
    const { plan } = await syncStores(source, store);
    assert.deepEqual(plan.copyFiles, []);
    const complete = stub.calls("CompleteMultipartUpload")[0];
    assert.ok(complete);
    assert.equal(complete.headers["if-match"], etag);
    assert.equal(complete.headers["if-none-match"], undefined);
    const parts = stub.calls("UploadPartCopy");
    assert.deepEqual(
      parts.map((part) => part.headers["x-amz-copy-source-range"]),
      ["bytes=0-7", "bytes=8-15", "bytes=16-16"],
    );
    for (const part of parts) assert.equal(part.headers["x-amz-copy-source-if-match"], etag);
    await assertRefreshed(store, stub, entry.hash, cutoff);
    assert.deepEqual(
      new Uint8Array(await new Response(await openFiles(store).read(entry.id)).arrayBuffer()),
      new Uint8Array(bytes),
    );
  });
}

for (const phase of ["last part", "completion"]) {
  test(`syncStores concurrent multipart renewals collide at ${phase}`, async () => {
    const { store, stub } = await open("aws", true, { copyMaxBytes: 10, copyPartBytes: 8 });
    const source = await openBlobStore("memory:");
    const bytes = data(17, 8);
    const files = openFiles(source);
    const entries = [await files.put(bytes, { name: "a" }), await files.put(bytes, { name: "b" })];
    const { hash, cutoff } = plantOld(stub, bytes);
    const handle = stub.handle.bind(stub);
    const renewed = Promise.withResolvers<void>();
    let paused = false;
    stub.handle = async (request, options) => {
      const completing = request.method === "POST" && request.query?.uploadId !== undefined;
      if (!paused && (phase === "completion" ? completing : request.query?.partNumber === "3")) {
        paused = true;
        await renewed.promise;
      }
      const answer = await handle(request, options);
      if (completing) renewed.resolve();
      return answer;
    };
    await syncStores(source, store);
    assert.equal(stub.calls("AbortMultipartUpload").length, 1);
    await assertRefreshed(store, stub, hash, cutoff);
    for (const entry of entries) {
      const stream = await openFiles(store).read(entry.id);
      assert.deepEqual(
        new Uint8Array(await new Response(stream).arrayBuffer()),
        new Uint8Array(bytes),
      );
    }
  });
}

test("syncStores restores a blob deleted before multipart renewal completes", async () => {
  const { store, stub } = await open("aws", true, { copyMaxBytes: 10, copyPartBytes: 8 });
  const source = await openBlobStore("memory:");
  const bytes = data(17, 8);
  const entry = await openFiles(source).put(bytes);
  const { hash } = plantOld(stub, bytes);
  const handle = stub.handle.bind(stub);
  stub.handle = (request, options) => {
    if (request.method === "POST" && request.query?.uploadId !== undefined) {
      stub.objects.delete(objectKey(hash));
    }
    return handle(request, options);
  };
  await syncStores(source, store);
  assert.equal(stub.calls("AbortMultipartUpload").length, 1);
  const stream = await openFiles(store).read(entry.id);
  assert.deepEqual(new Uint8Array(await new Response(stream).arrayBuffer()), new Uint8Array(bytes));
});
