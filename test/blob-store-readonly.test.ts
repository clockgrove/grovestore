import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import {
  type BlobStore,
  type ReadonlyBlobStore,
  type StoreBackend,
  StoreRegistry,
} from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const bytes = new TextEncoder().encode("read only");
const hash = sha256Hex(bytes);
const writes = ["put", "putStream", "putFile", "remove", "removeIf", "share", "uploadLink"];

async function open(kind: "memory" | "file"): Promise<BlobStore> {
  const adapter = kind === "memory" ? memoryAdapter : fileAdapter;
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter(adapter);
  if (kind === "memory") return registry.open("memory:");
  const dir = await tempDir("readonly");
  dirs.push(dir);
  return registry.open(pathToFileURL(dir).href);
}

function typeChecks(ro: ReadonlyBlobStore): void {
  // @ts-expect-error a read-only store has no put
  ro.put(bytes);
  // @ts-expect-error a read-only store has no putStream
  void ro.putStream;
  // @ts-expect-error a read-only store has no putFile
  void ro.putFile;
  // @ts-expect-error a read-only store has no remove
  void ro.remove;
  // @ts-expect-error a read-only store has no removeIf
  void ro.removeIf;
  // @ts-expect-error a read-only store has no share
  void ro.share;
  // @ts-expect-error a read-only store has no uploadLink
  void ro.uploadLink;
  // @ts-expect-error a read-only handle has no remove
  void ro.blob(hash).remove;
  // @ts-expect-error a read-only handle has no share
  void ro.blob(hash).share;
}
void typeChecks;

for (const kind of ["memory", "file"] as const) {
  describe(`readonly() over a ${kind} store`, () => {
    it("has no write member and reads work", async () => {
      const store = await open(kind);
      await store.put(bytes);
      const ro = store.readonly();
      for (const name of writes) assert.equal(name in ro, false, name);
      const handle = ro.blob(hash);
      assert.equal("share" in handle, false);
      assert.equal("remove" in handle, false);
      assert.ok(Object.isFrozen(handle));
      assert.equal(await handle.text(), "read only");
      assert.deepEqual(await ro.get(hash), bytes);
      assert.equal(await ro.has(hash), true);
      assert.equal((await ro.stat(hash)).size, bytes.length);
      assert.deepEqual(
        new Uint8Array(await new Response(await ro.getStream(hash)).arrayBuffer()),
        bytes,
      );
      const dir = await tempDir("readonly-out");
      dirs.push(dir);
      await ro.getFile(hash, join(dir, "out"));
      assert.deepEqual(new Uint8Array(await readFile(join(dir, "out"))), bytes);
      const seen: string[] = [];
      for await (const h of ro.list?.() ?? []) seen.push(h);
      assert.deepEqual(seen, [hash]);
      assert.throws(() => ro.blob("nope"), { kind: "invalid_input" });
    });

    it("describes itself as read-only and is closed", async () => {
      const store = await open(kind);
      const ro = store.readonly();
      const full = await store.describe();
      const d = await ro.describe();
      assert.equal(d.readonly, true);
      assert.equal(full.readonly, undefined);
      const none = { state: "unsupported", learnedBy: "adapter" };
      for (const op of ["put", "remove", "share", "upload"] as const)
        assert.deepEqual(d.operations[op], none);
      assert.deepEqual(d.operations.get, full.operations.get);
      assert.equal(ro.readonly(), ro);
      assert.ok(Object.isFrozen(ro));
      for (const value of Object.values(ro)) assert.notEqual(value, store);
      assert.throws(() => (ro as unknown as BlobStore).put(bytes), TypeError);
    });
  });
}

it("readonly() hides share and uploadLink a backend has", async () => {
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter({
      scheme: "custom",
      async open() {
        return {
          async describe() {
            return { identity: "custom", auth: "none" };
          },
          async put() {},
          async get() {
            return undefined;
          },
          async has() {
            return false;
          },
          async remove() {
            return false;
          },
          async share() {
            return { url: "https://share.example/x", expiresAt: new Date(), expiresInS: 60 };
          },
          async uploadLink() {
            return {
              url: "https://upload.example/x",
              method: "PUT",
              headers: {},
              expiresAt: new Date(),
              expiresInS: 60,
            };
          },
        } as unknown as StoreBackend;
      },
    })
    .open("custom://bucket");
  assert.ok(store.share && store.uploadLink && store.remove);
  const ro = store.readonly();
  for (const name of writes) assert.equal(name in ro, false, name);
  const d = await ro.describe();
  assert.equal(d.operations.share.state, "unsupported");
  assert.equal(d.operations.upload.state, "unsupported");
  assert.equal(d.operations.remove.state, "unsupported");
  assert.equal(d.readonly, true);
});
