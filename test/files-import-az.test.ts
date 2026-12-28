import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { type OriginalPage, originalsOf } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { azStub } from "./helpers/az-stub.ts";

const open = (stub: Awaited<ReturnType<typeof azStub>>) =>
  openBlobStore("az://account/container/pre", {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: [
      {
        name: "test",
        async resolve() {
          return { kind: "accountKey", accountKey: Buffer.alloc(32, 42).toString("base64") };
        },
      },
    ],
  });

async function bytesOf(stream: ReadableStream<Uint8Array>) {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

test("az skips empty slash markers", async (t) => {
  const stub = await azStub(t);
  await stub.placeAt("photos/", Buffer.alloc(0));
  const files = openFiles(await open(stub));
  for (const dryRun of [true, false]) {
    for await (const finding of files.importOriginals({ prefix: "", dryRun }))
      assert.fail(`Unexpected ${finding.kind} for ${finding.key}`);
  }
});

test("az skips hdi_isfolder markers", async (t) => {
  const stub = await azStub(t);
  await stub.placeAt("photos", Buffer.alloc(0), { metadata: { hdi_isfolder: "true" } });
  await stub.placeAt("docs", Buffer.from("x"), { metadata: { HDI_ISFOLDER: "True" } });
  const files = openFiles(await open(stub));
  for (const dryRun of [true, false]) {
    for await (const finding of files.importOriginals({ prefix: "", dryRun }))
      assert.fail(`Unexpected ${finding.kind} for ${finding.key}`);
  }
});

test("az imports an ordinary empty file", async (t) => {
  const stub = await azStub(t);
  await stub.placeAt("empty.txt", Buffer.alloc(0), { metadata: { hdi_isfolder: "false" } });
  const files = openFiles(await open(stub));
  const found = [];
  for await (const finding of files.importOriginals({ prefix: "" })) found.push(finding);
  assert.deepEqual(
    found.map(({ kind, key }) => [kind, key]),
    [["imported", "empty.txt"]],
  );
  assert.equal((await files.latest("empty.txt"))?.size, 0);
});

test("az originals list, read and copy objects beside the store's own", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const originals = originalsOf(store);
  assert.ok(originals);
  const photo = Buffer.from("photo bytes");
  for (const name of ["a/1.txt", "a/2.txt", "a/3.txt", "b/1.txt"])
    await stub.placeAt(name, Buffer.from(name));
  await stub.placeAt("a/photo.jpg", photo, {
    contentType: "image/jpeg",
    metadata: { owner: "me" },
  });
  const other = Buffer.from("other");
  await stub.place(createHash("sha256").update(other).digest("hex"), other);
  await stub.placeAt("pre/metadata/entry", Buffer.from("{}"));
  await stub.placeAt("pre/sha256/abc", Buffer.from("x"));

  stub.state.pageSize = 2;
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page: OriginalPage = await originals.list("a/", { cursor });
    assert.ok(page.items.length <= 2);
    keys.push(...page.items.map((item) => item.key));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(keys, ["a/1.txt", "a/2.txt", "a/3.txt", "a/photo.jpg"]);

  stub.state.pageSize = 1000;
  const all = (await originals.list("")).items;
  assert.deepEqual(
    all.map((item) => item.key),
    ["a/1.txt", "a/2.txt", "a/3.txt", "a/photo.jpg", "b/1.txt"],
  );
  const listed = all.find((item) => item.key === "a/photo.jpg");
  assert.equal(listed?.size, photo.length);
  assert.match(listed?.identity.etag ?? "", /^"0x8D\d+"$/);

  const read = await originals.read("a/photo.jpg");
  assert.deepEqual(await bytesOf(read.stream), photo);
  assert.equal(read.size, photo.length);
  assert.equal(read.contentType, "image/jpeg");
  assert.deepEqual(read.metadata, { owner: "me" });
  assert.deepEqual(read.identity, listed?.identity);
  assert.equal((await originals.read("a/1.txt")).metadata, undefined);
  await assert.rejects(
    originals.read("a/missing"),
    (error) => error instanceof StoreError && error.kind === "not_found",
  );

  const hash = createHash("sha256").update(photo).digest("hex");
  const { received, commits } = stub.state;
  assert.equal(await originals.copy("a/photo.jpg", read.identity, hash), "copied");
  assert.deepEqual(
    stub.state.copies.map(({ source, target }) => ({ source, target })),
    [{ source: "/container/a/photo.jpg", target: `/container/pre/sha256/${hash}` }],
  );
  assert.equal(stub.state.copies[0]?.ifMatch, read.identity.etag);
  assert.equal(stub.state.received, received);
  assert.equal(stub.state.commits, commits);
  assert.deepEqual(Buffer.from(await store.get(hash)), photo);
  assert.deepEqual(stub.inspect(hash).metadata, {});
  assert.equal(stub.inspect(hash).contentType, undefined);
  assert.ok(stub.has("a/photo.jpg"));
  assert.equal(await originals.copy("a/photo.jpg", read.identity, hash), "copied");
});

test("az copy reports a changed or vanished original and writes nothing", async (t) => {
  const stub = await azStub(t);
  const originals = originalsOf(await open(stub));
  assert.ok(originals);
  const hash = createHash("sha256").update("old").digest("hex");
  await stub.placeAt("f", Buffer.from("old"));
  const { identity } = await originals.read("f");
  await stub.placeAt("f", Buffer.from("new"));
  assert.equal(await originals.copy("f", identity, hash), "changed");
  assert.equal(stub.has(`pre/sha256/${hash}`), false);
  assert.equal(await originals.copy("gone", identity, hash), "changed");
  assert.equal(stub.has(`pre/sha256/${hash}`), false);
});
