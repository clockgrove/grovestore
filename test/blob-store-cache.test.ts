import assert from "node:assert/strict";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { type CacheStoreOptions, createCacheAdapter } from "../src/blob-store-cache.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { type FaultCall, runStoreSuite, withStoreFaults } from "../src/blob-store-suite.ts";
import {
  type BlobStore,
  StoreError,
  type StoreErrorKind,
  openBlobStore,
} from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);
const kindOf = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

type Fault = (call: FaultCall) => StoreErrorKind | undefined;

/** A file store in a fresh folder; `fault.on` makes chosen calls fail. */
async function folderStore(): Promise<{
  dir: string;
  store: BlobStore;
  fault: { on: Fault | undefined };
}> {
  const dir = await tempDir("blob-cache-");
  dirs.push(dir);
  const fault: { on: Fault | undefined } = { on: undefined };
  const adapter = withStoreFaults(fileAdapter, (call) => fault.on?.(call));
  const store = await openBlobStore(pathToFileURL(dir).href, { adapters: [adapter] });
  return { dir, store, fault };
}

async function plant(dir: string, hash: string, bytes: Uint8Array): Promise<void> {
  await mkdir(join(dir, "sha256"), { recursive: true });
  await writeFile(join(dir, "sha256", hash), bytes);
}

async function folderBytes(dir: string): Promise<number> {
  const names = await readdir(join(dir, "sha256")).catch(() => []);
  let sum = 0;
  for (const name of names) sum += (await stat(join(dir, "sha256", name))).size;
  return sum;
}

async function combine(options: CacheStoreOptions): Promise<BlobStore> {
  return openBlobStore(`${options.scheme ?? "cache"}:`, {
    adapters: [createCacheAdapter(options)],
  });
}

async function collect<T>(items: AsyncIterable<T> | undefined): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items ?? []) all.push(item);
  return all;
}

const text = async (stream: ReadableStream<Uint8Array>) => new Response(stream).text();

describe("cache store", () => {
  for (const kind of ["folder", "memory"] as const) {
    it(`passes the store suite with a ${kind} cache`, async () => {
      const origin = await folderStore();
      const cache = kind === "folder" ? await folderStore() : undefined;
      const adapter = createCacheAdapter({
        origin: origin.store,
        cache: cache?.store,
        maxBytes: 1 << 20,
      });
      const report = await runStoreSuite({
        adapter,
        uri: "cache:",
        place: async (hash, bytes) => {
          await plant(origin.dir, hash, bytes);
          if (cache) await plant(cache.dir, hash, bytes);
        },
      });
      const lines = report.checks.map(
        (c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`,
      );
      assert.equal(report.passed, true, lines.join("\n"));
    });
  }

  it("refuses limits that are not positive safe integers or that disagree", async () => {
    const { store } = await folderStore();
    for (const maxBytes of [0, -1, 1.5, Number.NaN, 2 ** 60]) {
      assert.throws(() => createCacheAdapter({ origin: store, maxBytes }), kindOf("invalid_input"));
    }
    assert.throws(
      () => createCacheAdapter({ origin: store, maxBytes: 10, maxBlobBytes: 11 }),
      (e) => e instanceof StoreError && e.details?.option === "maxBlobBytes",
    );
  });

  it("keeps recent blobs within the size limit", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const [a, b, c] = await Promise.all(
      ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc"].map((t) => origin.store.put(enc(t))),
    );
    const big = await origin.store.put(enc("x".repeat(20)));
    const store = await combine({
      origin: origin.store,
      cache: cache.store,
      maxBytes: 25,
      maxBlobBytes: 12,
    });
    for (const hash of [a, b, a, c] as string[]) await store.get(hash);
    assert.equal(await cache.store.has(a as string), true);
    assert.equal(await cache.store.has(b as string), false);
    assert.equal(await cache.store.has(c as string), true);
    assert.ok((await folderBytes(cache.dir)) <= 25);
    await store.get(big);
    assert.equal(await text(await store.getStream(big)), "x".repeat(20));
    assert.equal(await cache.store.has(big), false);
  });

  it("keeps counting a copy it could not remove", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const [a, b, c, d] = await Promise.all(
      ["aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc", "dddddddddd"].map((t) => origin.store.put(enc(t))),
    );
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 25 });
    cache.fault.on = (call) => (call.operation === "remove" ? "unavailable" : undefined);
    for (const hash of [a, b, c] as string[]) await store.get(hash);
    assert.equal(await folderBytes(cache.dir), 30);
    await assert.rejects(store.remove?.(a as string) as Promise<boolean>, kindOf("unavailable"));
    cache.fault.on = undefined;
    await store.get(d as string);
    assert.ok((await folderBytes(cache.dir)) <= 25);
    assert.equal(await store.remove?.(a as string), false);
    assert.equal(await cache.store.has(a as string), false);
  });

  it("fills the cache from a stream and from a put", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const hash = await origin.store.put(enc("streamed bytes"));
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    assert.equal(await text(await store.getStream(hash)), "streamed bytes");
    assert.equal(await cache.store.has(hash), true);
    const written = await store.put(enc("written bytes"));
    assert.equal(await cache.store.has(written), true);
    assert.equal(await origin.store.has(written), true);
  });

  it("never serves a damaged cached copy", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const bytes = enc("the good bytes");
    const hash = await origin.store.put(bytes);
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    assert.deepEqual(await store.get(hash), bytes);
    for (const read of [
      () => store.get(hash).then((b) => new TextDecoder().decode(b)),
      async () => text(await store.getStream(hash)),
    ]) {
      await plant(cache.dir, hash, enc("damaged bytes"));
      assert.equal(await read(), "the good bytes");
      assert.deepEqual(await cache.store.get(hash), bytes);
    }
  });

  it("serves a range from the cached bytes or the origin", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const hash = await origin.store.put(enc("0123456789"));
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    const range = { offset: 3, length: 4 };
    assert.equal(await text((await store.getRangeUnverified?.(hash, range)) as never), "3456");
    await store.get(hash);
    assert.equal(await text((await store.getRangeUnverified?.(hash, range)) as never), "3456");
  });

  it("knows what a reopened folder cache holds", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const [a, b] = await Promise.all(
      ["aaaaaaaaaa", "bbbbbbbbbb"].map((t) => origin.store.put(enc(t))),
    );
    const first = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    await first.get(a as string);
    await first.get(b as string);
    assert.equal(await folderBytes(cache.dir), 20);
    const second = await combine({ origin: origin.store, cache: cache.store, maxBytes: 10 });
    assert.equal(await folderBytes(cache.dir), 10);
    assert.equal(await second.has(a as string), true);
    assert.equal(await second.has(b as string), true);
  });

  it("removes through the origin and the cache", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const hash = await origin.store.put(enc("short lived"));
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    await store.get(hash);
    assert.equal(await store.remove?.(hash), true);
    assert.equal(await cache.store.has(hash), false);
    await assert.rejects(store.get(hash), kindOf("not_found"));
  });

  it("lists from the origin only", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const inOrigin = await origin.store.put(enc("in the origin"));
    await cache.store.put(enc("only cached"));
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    assert.deepEqual(await collect(store.list?.()), [inOrigin]);
    assert.equal((await collect(store.listEntries?.()))[0]?.hash, inOrigin);
    origin.fault.on = (call) => (call.operation === "list" ? "unavailable" : undefined);
    await assert.rejects(collect(store.list?.()), kindOf("unavailable"));
  });

  it("describes what the combination can do", async () => {
    const origin = await folderStore();
    const cache = await folderStore();
    const store = await combine({ origin: origin.store, cache: cache.store, maxBytes: 100 });
    const described = await store.describe();
    assert.equal(described.operations.share.state, "unsupported");
    assert.equal(described.operations.upload.state, "unsupported");
    assert.equal(described.operations.get.state, "allowed");
    assert.ok(described.identity.includes(" + "));
  });
});
