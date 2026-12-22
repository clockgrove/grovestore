import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { originalsOf } from "../src/blob-store-core.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { createS3Stub, type S3Stub } from "./helpers/s3-stub.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);

async function open(): Promise<{ stub: S3Stub; store: BlobStore }> {
  const stub = createS3Stub("aws");
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter(
    createS3Adapter({ requestHandler: stub }),
  );
  registry.registerCredentialSource({
    name: "keys",
    resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
  });
  return { stub, store: await registry.open("s3://bucket/grove") };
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
