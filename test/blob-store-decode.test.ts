import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { withStoreFaults } from "../src/blob-store-suite.ts";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";

const openMemory = (adapter = memoryAdapter): Promise<BlobStore> =>
  new StoreRegistry({ builtIns: false }).registerAdapter(adapter).open("memory:");

const decodeError = (reason: string) => (e: unknown) =>
  e instanceof StoreError &&
  e.kind === "invalid_input" &&
  e.details?.reason === reason &&
  e.details?.operation === "get";

describe("decoding a blob handle", () => {
  it("fails invalid UTF-8 as not_utf8, not hash_mismatch", async () => {
    const store = await openMemory();
    const bytes = new Uint8Array([0xff, 0xfe, 0x41]);
    const hash = await store.put(bytes);
    await assert.rejects(store.blob(hash).text(), decodeError("not_utf8"));
    await assert.rejects(store.blob(hash).json(), decodeError("not_utf8"));
    await assert.deepEqual(await store.blob(hash).bytes(), bytes);
  });

  it("fails invalid JSON as not_json, keeping the parse error as cause", async () => {
    const store = await openMemory();
    const hash = await store.put("{nope");
    await assert.rejects(store.blob(hash).json(), (e: unknown) => {
      assert.ok(decodeError("not_json")(e));
      assert.ok((e as StoreError).cause instanceof SyntaxError);
      return true;
    });
    assert.equal(await store.blob(hash).text(), "{nope");
  });

  it("still fails hash_mismatch on a corrupted blob", async () => {
    const hash = sha256Hex(new TextEncoder().encode("hello"));
    const faulty = withStoreFaults(memoryAdapter, (call) =>
      call.operation === "get" ? "hash_mismatch" : undefined,
    );
    const store = await openMemory(faulty);
    await store.put("hello");
    await assert.rejects(
      store.blob(hash).text(),
      (e: unknown) => e instanceof StoreError && e.kind === "hash_mismatch",
    );
  });
});
