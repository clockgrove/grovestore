import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { type BlobStore, StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function plant(count: number): Promise<{ store: BlobStore; sorted: string[] }> {
  const dir = await tempDir("blob-file-list-");
  dirs.push(dir);
  const folder = join(dir, "sha256");
  await mkdir(folder);
  const hashes: string[] = [];
  for (let i = 0; i < count; i++) hashes.push(sha256Hex(new TextEncoder().encode(`blob ${i}`)));
  await Promise.all(hashes.map((h) => writeFile(join(folder, h), "x")));
  await writeFile(join(folder, "junk"), "x");
  await writeFile(join(folder, `.${hashes[0]}.x.tmp`), "x");
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
  return { store, sorted: [...hashes].sort() };
}

async function countingStats<T>(run: () => Promise<T>): Promise<{ result: T; stats: number }> {
  const { stat, lstat } = fsp;
  let stats = 0;
  fsp.stat = ((...args: Parameters<typeof stat>) => {
    stats++;
    return stat(...args);
  }) as typeof stat;
  fsp.lstat = ((...args: Parameters<typeof lstat>) => {
    stats++;
    return lstat(...args);
  }) as typeof lstat;
  syncBuiltinESMExports();
  try {
    const result = await run();
    return { result, stats };
  } finally {
    fsp.stat = stat;
    fsp.lstat = lstat;
    syncBuiltinESMExports();
  }
}

describe("file listing resumes after a hash", () => {
  it("lists the later hashes in order without a stat", async () => {
    const { store, sorted } = await plant(2000);
    assert.ok(store.list);
    const { result, stats } = await countingStats(async () => {
      const seen: string[] = [];
      for await (const hash of store.list?.({ after: sorted[999] }) ?? []) seen.push(hash);
      return seen;
    });
    assert.deepEqual(result, sorted.slice(1000));
    assert.equal(stats, 0);
  });

  it("yields the first entry of listEntries with at most one stat", async () => {
    const { store, sorted } = await plant(2000);
    assert.ok(store.listEntries);
    const { result, stats } = await countingStats(async () => {
      const entries = store.listEntries?.({ after: sorted[999] });
      assert.ok(entries);
      const it = entries[Symbol.asyncIterator]();
      const first = await it.next();
      await it.return?.();
      return first.value?.hash;
    });
    assert.equal(result, sorted[1000]);
    assert.ok(stats <= 1, `stats ${stats}`);
  });

  it("lists nothing after the last hash and reports resumes", async () => {
    const { store, sorted } = await plant(50);
    const seen: string[] = [];
    for await (const hash of store.list?.({ after: sorted.at(-1) }) ?? []) seen.push(hash);
    assert.deepEqual(seen, []);
    assert.equal((await store.describe()).operations.list.resumes, true);
  });
});
