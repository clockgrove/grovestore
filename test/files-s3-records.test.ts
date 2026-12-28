import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreRegistry } from "../src/blob-store.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

async function open() {
  const stub = createS3Stub("aws");
  const registry = new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource({
      name: "keys",
      resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
    });
  const store = await registry.open("s3://bucket/grove");
  const records = recordsOf(store);
  assert.ok(records);
  return { stub, store, records, files: openFiles(store) };
}

async function all<T>(items: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

const bytes = (value: string) => new TextEncoder().encode(value);

test("record replacement leaves blob writes create-only", async () => {
  const { stub, store, records } = await open();
  await store.put(bytes("blob"));
  await store.put(bytes("blob"));
  assert.deepEqual(
    stub.calls("PutObject").map((r) => r.status),
    [200, 412],
  );
  await records.put("sha256/key", bytes("first"));
  await records.put("sha256/key", bytes("second"));
  assert.deepEqual(await records.get("sha256/key"), bytes("second"));
  assert.deepEqual(
    stub.calls("PutObject").map((r) => r.headers["if-none-match"]),
    ["*", "*", undefined, undefined],
  );
});

for (const op of ["remove", "erase", "removeName"] as const) {
  test(`interrupted ${op} finishes after a refused delete`, async () => {
    const { stub, store, records, files } = await open();
    const entry = await files.put("content", { name: "file" });
    const remove = () =>
      op === "remove"
        ? files.remove(entry.id)
        : op === "erase"
          ? files.erase(entry.id, { keepWrittenWithinMs: 0 })
          : files.removeName("file");
    stub.script("DeleteObject", { status: 403, code: "AccessDenied" });
    await assert.rejects(remove(), { kind: "forbidden" });
    assert.equal((await records.list("removing/")).keys.length, 1);
    assert.deepEqual(await files.get(entry.id), entry);

    assert.deepEqual(
      await remove(),
      op === "remove" ? true : op === "erase" ? { removed: true, fileDeleted: true } : 1,
    );
    assert.deepEqual((await records.list("removing/")).keys, []);
    assert.deepEqual(await all(files.byName("file")), []);
    assert.deepEqual(await all(files.withHash(entry.hash)), []);
    await assert.rejects(files.get(entry.id), { kind: "not_found" });
    await assert.rejects(files.read(entry.id), { kind: "not_found" });
    assert.equal(await store.has(entry.hash), op !== "erase");
  });
}

test("a changed original imports again and the next run skips it", async () => {
  const { stub, files } = await open();
  const run = () => all(files.importOriginals({ prefix: "in/" }));
  stub.plant("in/file", bytes("first"));
  assert.equal((await run())[0]?.kind, "imported");
  stub.plant("in/file", bytes("other"));
  const [changed] = await run();
  assert.equal(changed?.kind, "imported");
  assert.equal(await new Response(await files.read(changed.entry.id)).text(), "other");
  assert.equal((await run())[0]?.kind, "skipped");
});

test("files.put succeeds when the SDK retries a record after a lost response", async () => {
  const { stub, files } = await open();
  const handle = stub.handle.bind(stub);
  let lost: string | undefined;
  stub.handle = async (request, options) => {
    const result = await handle(request, options);
    const call = stub.requests.at(-1);
    if (
      !lost &&
      call?.operation === "PutObject" &&
      call.key.startsWith("grove/metadata/") &&
      call.status === 200
    ) {
      lost = call.key;
      throw Object.assign(new Error("lost response"), { code: "ECONNRESET" });
    }
    return result;
  };
  const entry = await files.put("content", { name: "file" });
  assert.ok(lost);
  assert.deepEqual(
    stub
      .calls("PutObject")
      .filter((r) => r.key === lost)
      .map((r) => r.status),
    [200, 200],
  );
  assert.deepEqual(await files.get(entry.id), entry);
});
