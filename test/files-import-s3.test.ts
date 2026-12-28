import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { originalsOf } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { createS3Stub, type S3Stub } from "./helpers/s3-stub.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);

async function open(
  limits: { copyMaxBytes?: number; copyPartBytes?: number } = {},
  conditionalWrites = true,
): Promise<{ stub: S3Stub; store: BlobStore }> {
  const stub = createS3Stub("aws");
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter(
    createS3Adapter({ requestHandler: stub, ...limits }),
  );
  registry.registerCredentialSource({
    name: "keys",
    resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
  });
  return {
    stub,
    store: await registry.open(`s3://bucket/grove?conditionalWrites=${conditionalWrites}`),
  };
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

test("list returns the keys under a prefix in order, without the store's own areas", async () => {
  const { stub, store } = await open();
  const originals = originalsOf(store);
  assert.ok(originals);
  stub.plant("photos/b.jpg", text("b"));
  stub.plant("photos/a.jpg", text("aa"));
  stub.plant("photos/dir/", new Uint8Array());
  stub.plant("docs/x.txt", text("x"));
  stub.plant("grove/sha256/abc", text("blob"));
  stub.plant("grove/metadata/rec", text("record"));
  const all = await originals.list("");
  assert.deepEqual(
    all.items.map((i) => [i.key, i.size]),
    [
      ["docs/x.txt", 1],
      ["photos/a.jpg", 2],
      ["photos/b.jpg", 1],
    ],
  );
  assert.equal(all.cursor, undefined);
  const item = all.items[1];
  assert.equal(item?.identity.etag, stub.objects.get("photos/a.jpg")?.etag);
  assert.equal(item?.identity.modifiedAt, stub.objects.get("photos/a.jpg")?.modified.getTime());
  assert.deepEqual(
    (await originals.list("photos/")).items.map((i) => i.key),
    ["photos/a.jpg", "photos/b.jpg"],
  );
});

test("list pages by 1000 keys with a cursor", async () => {
  const { stub, store } = await open();
  const originals = originalsOf(store);
  assert.ok(originals);
  for (let i = 0; i < 1005; i++) stub.plant(`bulk/${String(i).padStart(5, "0")}`, text("x"));
  const first = await originals.list("bulk/");
  assert.equal(first.items.length, 1000);
  assert.ok(first.cursor);
  assert.equal(stub.calls("ListObjectsV2")[0]?.query["max-keys"], "1000");
  const second = await originals.list("bulk/", { cursor: first.cursor });
  assert.deepEqual(
    second.items.map((i) => i.key),
    ["00000", "00001", "00002", "00003", "00004"].map(
      (n) => `bulk/${String(Number(n) + 1000).padStart(5, "0")}`,
    ),
  );
  assert.equal(second.cursor, undefined);
});

test("read gives the bytes, content type, metadata and identity", async () => {
  const { stub, store } = await open();
  const originals = originalsOf(store);
  assert.ok(originals);
  stub.plant("a/note.txt", text("hello"), { contentType: "text/plain", metadata: { owner: "me" } });
  stub.plant("a/bare", text("bare"));
  const read = await originals.read("a/note.txt");
  assert.deepEqual(await bytesOf(read.stream), text("hello"));
  assert.equal(read.size, 5);
  assert.equal(read.contentType, "text/plain");
  assert.deepEqual(read.metadata, { owner: "me" });
  assert.equal(read.identity.etag, stub.objects.get("a/note.txt")?.etag);
  const bare = await originals.read("a/bare");
  assert.equal(bare.metadata, undefined);
  await bare.stream.cancel();
  await assert.rejects(
    originals.read("a/missing"),
    (error) => error instanceof StoreError && error.kind === "not_found",
  );
});

test("copy places the bytes under the hash with a server-side copy", async () => {
  const { stub, store } = await open();
  const originals = originalsOf(store);
  assert.ok(originals);
  const bytes = text("copy me, do not upload me");
  const hash = sha(bytes);
  stub.plant("in/file.bin", bytes, { contentType: "image/png", metadata: { owner: "me" } });
  const { identity } = (await originals.list("in/")).items[0] ?? {};
  assert.ok(identity);
  assert.equal(await originals.copy("in/file.bin", identity, hash), "copied");
  const blob = stub.objects.get(`grove/sha256/${hash}`);
  assert.deepEqual(new Uint8Array(blob?.bytes ?? []), bytes);
  assert.equal(blob?.contentType, undefined);
  assert.equal(blob?.metadata, undefined);
  assert.equal(stub.calls("CopyObject").length, 1);
  assert.equal(stub.calls("PutObject").length, 0);
  assert.equal(stub.calls("UploadPart").length, 0);
  assert.deepEqual(await store.get(hash), bytes);
  assert.ok(stub.objects.has("in/file.bin"));
});

test("copy with a stale etag reports changed and writes nothing", async () => {
  const { stub, store } = await open();
  const originals = originalsOf(store);
  assert.ok(originals);
  stub.plant("in/file.bin", text("one"));
  const { identity } = (await originals.list("in/")).items[0] ?? {};
  assert.ok(identity);
  stub.plant("in/file.bin", text("two"));
  const hash = sha(text("one"));
  assert.equal(await originals.copy("in/file.bin", identity, hash), "changed");
  assert.equal(stub.objects.has(`grove/sha256/${hash}`), false);
  assert.equal(await originals.copy("in/gone", identity, hash), "changed");
  assert.equal(stub.objects.has(`grove/sha256/${hash}`), false);
});

test("copy of an object over CopyObject's limit copies it in parts inside the store", async () => {
  const { stub, store } = await open({ copyMaxBytes: 10, copyPartBytes: 8 });
  const originals = originalsOf(store);
  assert.ok(originals);
  const bytes = text("twenty-five bytes of text");
  const hash = sha(bytes);
  stub.plant("in/big.bin", bytes);
  const { identity } = (await originals.list("in/")).items[0] ?? {};
  assert.ok(identity);
  assert.equal(await originals.copy("in/big.bin", identity, hash), "copied");
  assert.deepEqual(new Uint8Array(stub.objects.get(`grove/sha256/${hash}`)?.bytes ?? []), bytes);
  const parts = stub.calls("UploadPartCopy");
  assert.equal(parts.length, 4);
  assert.deepEqual(
    parts.map((r) => r.headers["x-amz-copy-source-range"]),
    ["bytes=0-7", "bytes=8-15", "bytes=16-23", "bytes=24-24"],
  );
  for (const r of parts) assert.equal(r.headers["x-amz-copy-source-if-match"], identity.etag);
  assert.equal(stub.calls("CopyObject").length, 0);
  assert.equal(stub.calls("PutObject").length, 0);
  assert.equal(stub.calls("UploadPart").length, 0);
  assert.equal(stub.uploads.size, 0);
  assert.deepEqual(await store.get(hash), bytes);
  assert.ok(stub.objects.has("in/big.bin"));
});

test("copy in parts of an object changed since its read reports changed and leaves no upload", async () => {
  const { stub, store } = await open({ copyMaxBytes: 10, copyPartBytes: 8 });
  const originals = originalsOf(store);
  assert.ok(originals);
  stub.plant("in/big.bin", text("twenty-five bytes of text"));
  const { identity } = (await originals.list("in/")).items[0] ?? {};
  assert.ok(identity);
  stub.plant("in/big.bin", text("twenty-five other bytes!!"));
  const hash = sha(text("twenty-five bytes of text"));
  assert.equal(await originals.copy("in/big.bin", identity, hash), "changed");
  assert.equal(stub.objects.has(`grove/sha256/${hash}`), false);
  assert.equal(stub.uploads.size, 0);
  assert.equal(stub.calls("AbortMultipartUpload").length, 1);
});

for (const conditionalWrites of [true, false]) {
  for (const multipart of [false, true]) {
    const mode = `S3 import matrix, multipart=${multipart}, conditionalWrites=${conditionalWrites}`;
    const bytes = text(multipart ? "twelve bytes" : "small");
    const hash = sha(bytes);

    async function setup() {
      const { stub, store } = await open({ copyMaxBytes: 10, copyPartBytes: 6 }, conditionalWrites);
      stub.plant("in/a", bytes);
      const files = openFiles(store);
      async function run() {
        const results = [];
        for await (const { kind, key } of files.importOriginals({
          prefix: "in/",
          concurrency: 1,
        })) {
          results.push([key, kind]);
        }
        assert.equal(stub.uploads.size, 0);
        return results;
      }
      return { stub, store, files, run };
    }

    test(`${mode} imports identical originals`, async () => {
      const { stub, store, files, run } = await setup();
      stub.plant("in/b", bytes);
      assert.deepEqual(await run(), [
        ["in/a", "imported"],
        ["in/b", "imported"],
      ]);
      for (const name of ["in/a", "in/b"]) {
        assert.equal((await files.latest(name))?.hash, hash);
      }
      assert.deepEqual(await store.get(hash), bytes);
      assert.equal(stub.calls(multipart ? "CompleteMultipartUpload" : "CopyObject").length, 2);
    });

    test(`${mode} resumes after entry failure`, async () => {
      const { stub, store, files, run } = await setup();
      stub.script("PutObject", { status: 403, code: "AccessDenied" });
      assert.deepEqual(await run(), [["in/a", "failed"]]);
      assert.deepEqual(await store.get(hash), bytes);
      assert.equal(await files.latest("in/a"), undefined);
      assert.deepEqual(await run(), [["in/a", "imported"]]);
      assert.equal((await files.latest("in/a"))?.hash, hash);
      assert.deepEqual(await run(), [["in/a", "skipped"]]);
    });

    test(`${mode} refreshes an old held blob`, async () => {
      const { stub, run } = await setup();
      const key = `grove/sha256/${hash}`;
      stub.plant(key, bytes, { modified: new Date(0) });
      const start = Math.floor(Date.now() / 1000) * 1000;
      assert.deepEqual(await run(), [["in/a", "imported"]]);
      const blob = stub.objects.get(key);
      assert.ok(blob && blob.modified.getTime() >= start);
    });

    test(`${mode} replaces a wrong-size held blob`, async () => {
      const { stub, store, files, run } = await setup();
      stub.plant(`grove/sha256/${hash}`, text("x"));
      assert.deepEqual(await run(), [["in/a", "imported"]]);
      assert.equal((await files.latest("in/a"))?.hash, hash);
      assert.deepEqual(await store.get(hash), bytes);
    });

    test(`${mode} reports changed when the source changes during copy`, async () => {
      const { stub, store, files, run } = await setup();
      stub.plant(`grove/sha256/${hash}`, bytes);
      const handle = stub.handle.bind(stub);
      stub.handle = (request, options) => {
        if (
          request.headers["x-amz-copy-source"] &&
          (!multipart || stub.calls("UploadPartCopy").length === 1)
        ) {
          stub.plant("in/a", new Uint8Array(bytes.length));
        }
        return handle(request, options);
      };
      assert.deepEqual(await run(), [["in/a", "changed"]]);
      assert.equal(await files.latest("in/a"), undefined);
      assert.deepEqual(await store.get(hash), bytes);
    });
  }
}
