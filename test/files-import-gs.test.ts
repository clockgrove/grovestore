import assert from "node:assert/strict";
import { test } from "node:test";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { originalsOf } from "../src/blob-store-core.ts";
import { sha256Hex } from "../src/sha256.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { generateKeyPairSync } from "node:crypto";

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

async function setup(t: Parameters<typeof gsStub>[0]) {
  const stub = await gsStub(t);
  const store = await openBlobStore("gs://my-bucket/pre", {
    adapters: [stub.adapter],
    credentialSources,
  });
  const originals = originalsOf(store);
  assert.ok(originals);
  return { ...stub, store, originals };
}

async function collect(stream: ReadableStream<Uint8Array>) {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

test("gs lists originals in key order, by prefix and cursor, leaving out the store's areas", async (t) => {
  const { originals, store, plantOriginal, knobs } = await setup(t);
  await store.put(Buffer.from("kept"));
  plantOriginal("b.txt", Buffer.from("bb"));
  plantOriginal("a/one.txt", Buffer.from("1"));
  plantOriginal("a/two.txt", Buffer.from("22"));
  plantOriginal("a/dir/", Buffer.alloc(0));
  plantOriginal("pre/metadata/x", Buffer.from("record"));
  plantOriginal("pre-other/file", Buffer.from("beside"));

  const all = await originals.list("");
  assert.deepEqual(
    all.items.map(({ key, size }) => [key, size]),
    [
      ["a/one.txt", 1],
      ["a/two.txt", 2],
      ["b.txt", 2],
      ["pre-other/file", 6],
    ],
  );
  assert.equal(all.cursor, undefined);
  assert.match(all.items[0]?.identity.generation ?? "", /^\d+$/);
  assert.ok(all.items[0]?.identity.modifiedAt);
  assert.ok(all.items[0]?.identity.etag);
  assert.deepEqual(
    (await originals.list("a/")).items.map((item) => item.key),
    ["a/one.txt", "a/two.txt"],
  );

  knobs.pageSize = 3;
  const first = await originals.list("");
  assert.deepEqual(
    first.items.map((item) => item.key),
    ["a/one.txt", "a/two.txt"],
  );
  assert.ok(first.cursor);
  const next = await originals.list("", { cursor: first.cursor });
  assert.deepEqual(
    next.items.map((item) => item.key),
    ["b.txt", "pre-other/file"],
  );
});

test("gs reads an original with its content type, metadata and generation", async (t) => {
  const { originals, plantOriginal } = await setup(t);
  const generation = plantOriginal("docs/a.txt", Buffer.from("hello"), {
    contentType: "text/plain",
    metadata: { owner: "me" },
  });
  plantOriginal("docs/plain", Buffer.from("x"));
  const read = await originals.read("docs/a.txt");
  assert.equal((await collect(read.stream)).toString(), "hello");
  assert.equal(read.size, 5);
  assert.equal(read.contentType, "text/plain");
  assert.deepEqual(read.metadata, { owner: "me" });
  assert.equal(read.identity.generation, String(generation));
  assert.equal((await originals.read("docs/plain")).metadata, undefined);
  await assert.rejects(
    originals.read("docs/missing"),
    (error) => error instanceof StoreError && error.kind === "not_found",
  );
});

test("gs copies an original under its hash on the server and refuses a changed one", async (t) => {
  const { originals, store, plantOriginal, knobs, stats, metadataOf } = await setup(t);
  const bytes = Buffer.from("copy me");
  const hash = sha256Hex(bytes);
  plantOriginal("data/file.bin", bytes, { contentType: "text/plain", metadata: { a: "b" } });
  const { identity } = await originals.read("data/file.bin");

  const created = stats.created;
  assert.equal(await originals.copy("data/file.bin", identity, hash), "copied");
  assert.equal(knobs.rewrites.length, 1);
  assert.equal(knobs.rewrites[0]?.from, "data/file.bin");
  assert.equal(knobs.rewrites[0]?.to, `pre/sha256/${hash}`);
  assert.equal(stats.created, created);
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
  assert.equal(metadataOf(hash)?.contentType, "application/octet-stream");
  assert.equal(metadataOf(hash)?.metadata, undefined);

  const other = Buffer.from("replaced");
  plantOriginal("data/file.bin", other);
  const stale = sha256Hex(other);
  assert.equal(await originals.copy("data/file.bin", identity, stale), "changed");
  assert.equal(await store.has(stale), false);
  assert.equal(await originals.copy("data/gone", identity, stale), "changed");
  assert.equal(await store.has(stale), false);
});
