import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { type BlobStore, StoreError, type StoreBackend, StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { type Spy, spyOn } from "./helpers/spy-adapter.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const text = '{"name":"grove","n":3}';
const bytes = new TextEncoder().encode(text);
const hash = sha256Hex(bytes);

async function open(kind: "memory" | "file"): Promise<{ store: BlobStore; spy: Spy }> {
  const { adapter, spy } = spyOn(kind === "memory" ? memoryAdapter : fileAdapter);
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter(adapter);
  if (kind === "memory") return { store: await registry.open("memory:"), spy };
  const dir = await tempDir("handle");
  dirs.push(dir);
  return { store: await registry.open(pathToFileURL(dir).href), spy };
}

const rejects = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

for (const kind of ["memory", "file"] as const) {
  describe(`blob handle over a ${kind} store`, () => {
    it("makes no request when it is created", async () => {
      const { store, spy } = await open(kind);
      const before = spy.calls.length;
      const handle = store.blob(hash);
      assert.equal(handle.hash, hash);
      assert.equal(spy.calls.length, before);
    });

    it("reads bytes, text, JSON, a Blob, a stream and a file", async () => {
      const { store } = await open(kind);
      await store.put(bytes);
      const handle = store.blob(hash);
      assert.deepEqual(await handle.bytes(), bytes);
      assert.equal(await handle.text(), text);
      assert.deepEqual(await handle.json(), { name: "grove", n: 3 });
      assert.equal(await (await handle.blob()).text(), text);
      assert.deepEqual(
        new Uint8Array(await new Response(await handle.stream()).arrayBuffer()),
        bytes,
      );
      const dir = await tempDir("handle-out");
      dirs.push(dir);
      const target = join(dir, "out.json");
      await handle.file(target);
      assert.equal(await readFile(target, "utf8"), text);
    });

    it("checks every read against the hash", async () => {
      const { store, spy } = await open(kind);
      await store.put(bytes);
      spy.tamper = true;
      const handle = store.blob(hash);
      const dir = await tempDir("handle-bad");
      dirs.push(dir);
      await assert.rejects(handle.bytes(), rejects("hash_mismatch"));
      await assert.rejects(handle.text(), rejects("hash_mismatch"));
      await assert.rejects(handle.json(), rejects("hash_mismatch"));
      await assert.rejects(handle.blob(), rejects("hash_mismatch"));
      await assert.rejects(handle.file(join(dir, "bad")), rejects("hash_mismatch"));
      await assert.rejects(async () => {
        await new Response(await handle.stream()).arrayBuffer();
      }, rejects("hash_mismatch"));
    });

    it("tells stat, exists and a missing blob", async () => {
      const { store } = await open(kind);
      const handle = store.blob(hash);
      assert.equal(await handle.exists(), false);
      await assert.rejects(handle.text(), rejects("not_found"));
      await assert.rejects(handle.stat(), rejects("not_found"));
      await store.put(bytes);
      assert.equal(await handle.exists(), true);
      assert.equal((await handle.stat()).size, bytes.length);
    });

    it("removes the blob through the handle", async () => {
      const { store } = await open(kind);
      await store.put(bytes);
      const handle = store.blob(hash);
      assert.equal(typeof handle.remove, "function");
      assert.equal(await handle.remove?.(), true);
      assert.equal(await handle.exists(), false);
    });

    it("rejects a malformed hash at once", async () => {
      const { store, spy } = await open(kind);
      const before = spy.calls.length;
      assert.throws(() => store.blob("not-a-hash"), rejects("invalid_input"));
      assert.equal(spy.calls.length, before);
    });
  });
}

describe("blob handle members follow the store", () => {
  it("has no share on a memory store", async () => {
    const { store } = await open("memory");
    assert.equal(store.blob(hash).share, undefined);
  });

  it("has no remove or share on an https store", async () => {
    const registry = new StoreRegistry({
      builtIns: false,
      fetch: (async () => new Response(null, { status: 404 })) as typeof fetch,
    }).registerAdapter(httpsAdapter);
    const store = await registry.open("https://example.test/blobs");
    const handle = store.blob(hash);
    assert.equal(handle.remove, undefined);
    assert.equal(handle.share, undefined);
  });

  it("offers share where the store does, for the handle's hash", async () => {
    const shared: { hash: string; expiresInS?: number }[] = [];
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
              return true;
            },
            async share(sharedHash: string, options: { expiresInS?: number }) {
              shared.push({ hash: sharedHash, expiresInS: options.expiresInS });
              return {
                url: `https://share.example/${sharedHash}`,
                expiresAt: new Date(Date.now() + 60_000),
                expiresInS: 60,
              };
            },
          } as unknown as StoreBackend;
        },
      })
      .open("custom://bucket");
    const handle = store.blob(hash);
    assert.equal(typeof handle.share, "function");
    assert.equal(shared.length, 0);
    const link = await handle.share?.({ expiresInS: 60 });
    assert.equal(link?.url, `https://share.example/${hash}`);
    assert.deepEqual(shared, [{ hash, expiresInS: 60 }]);
  });
});

describe("a file store tampered on disk", () => {
  it("fails hash_mismatch on a handle read", async () => {
    const dir = await tempDir("handle-disk");
    dirs.push(dir);
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter(fileAdapter);
    const store = await registry.open(pathToFileURL(dir).href);
    await store.put(bytes);
    const path = join(dir, ...(await findFile(dir)));
    await writeFile(path, "tampered");
    await assert.rejects(store.blob(hash).text(), rejects("hash_mismatch"));
  });
});

async function findFile(dir: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const walk = async (parts: string[]): Promise<string[] | undefined> => {
    for (const entry of await readdir(join(dir, ...parts), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const found = await walk([...parts, entry.name]);
        if (found) return found;
      } else if (entry.name.includes(hash.slice(0, 8)) || entry.name === hash) {
        return [...parts, entry.name];
      }
    }
    return undefined;
  };
  const found = await walk([]);
  assert.ok(found, "the blob file is on disk");
  return found;
}
