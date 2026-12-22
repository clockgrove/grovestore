import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type BlobStore,
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  syncStores,
} from "../src/core.ts";
import { type RecordStore, recordsOf } from "../src/blob-store-core.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const WATCHED = new Set(["put", "putStream", "has", "stat", "remove", "removeIf"]);

/** A memory store that logs backend and records calls and throws at the call numbered `failAt`. */
async function spied(options: { records?: boolean } = {}) {
  const state = { count: 0, failAt: Number.POSITIVE_INFINITY, log: [] as string[] };
  const hit = (what: string) => {
    state.count++;
    state.log.push(what);
    if (state.count === state.failAt) throw new Error("interrupted");
  };
  const wrap = <T extends object>(object: T, prefix: string, only?: Set<string>): T =>
    new Proxy(object, {
      get(target, name) {
        const member = Reflect.get(target, name);
        if (typeof member !== "function" || (only && !only.has(String(name)))) return member;
        return (...args: unknown[]) => {
          hit(`${prefix}${String(name)}${typeof args[0] === "string" ? `:${args[0]}` : ""}`);
          return member.apply(target, args);
        };
      },
    });
  const adapter: StoreAdapter = {
    scheme: memoryAdapter.scheme,
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const records =
        options.records === false ? undefined : wrap(backend.records as RecordStore, "records.");
      return new Proxy(backend, {
        get(target, name, receiver) {
          if (name === "records") return records;
          const member = Reflect.get(target, name, receiver);
          if (typeof member !== "function" || !WATCHED.has(String(name))) return member;
          return (...args: unknown[]) => {
            hit(`${String(name)}:${typeof args[0] === "string" ? args[0] : ""}`);
            return member.apply(target, args);
          };
        },
      }) as StoreBackend;
    },
  };
  const store = await openBlobStore("memory:", { adapters: [adapter] });
  return { store, state };
}

const blobsOf = async (store: BlobStore) => (store.list ? all(store.list()) : []);

const plain = () => openBlobStore("memory:");

const idOfKey = (key: string) => {
  if (key.startsWith("unnamed/")) return key.slice(8);
  const match = /^names\/(.+)\/@\/(.+)$/.exec(key);
  return `${match?.[2]}/${match?.[1]}`;
};

async function entryIds(store: BlobStore) {
  const records = recordsOf(store) as RecordStore;
  const keys = [...(await records.list("unnamed/")).keys, ...(await records.list("names/")).keys];
  return keys.map(idOfKey).sort();
}

async function snapshot(store: BlobStore) {
  const records = recordsOf(store) as RecordStore;
  const keys: string[] = [];
  for (const prefix of ["unnamed/", "names/", "hashes/", "removing/"])
    keys.push(...(await records.list(prefix)).keys);
  return { keys: keys.sort(), blobs: (await blobsOf(store)).sort() };
}

const readText = async (store: BlobStore, hash: string) =>
  new TextDecoder().decode(await store.get(hash));

async function seed() {
  const source = await plain();
  const files = openFiles(source);
  const named = await files.put("named bytes", {
    name: "docs/a.txt",
    contentType: "text/plain",
    metadata: { owner: "x" },
    expiresAt: new Date("2100-01-01T00:00:00Z"),
  });
  const unnamed = await files.put("unnamed bytes");
  return { source, named, unnamed };
}

describe("syncStores copies", () => {
  it("copies entries with their ids and their files", async () => {
    const { source, named, unnamed } = await seed();
    const target = await plain();
    const result = await syncStores(source, target);
    assert.equal(result.dryRun, false);
    assert.deepEqual(result.plan.copyEntries, [named.id, unnamed.id].sort());
    assert.deepEqual(result.plan.copyFiles, [named.hash, unnamed.hash].sort());
    const files = openFiles(target);
    assert.deepEqual(await files.get(named.id), named);
    assert.deepEqual(await files.get(unnamed.id), unnamed);
    assert.equal(await readText(target, named.hash), "named bytes");
    assert.equal(await readText(target, unnamed.hash), "unnamed bytes");
  });

  it("copies a file the target lacks and skips one it holds by hash, whatever its size", async () => {
    const source = await plain();
    const files = openFiles(source);
    const held = await files.put("aaaa");
    const same = await files.put("bbbb");
    const { store: target, state } = await spied();
    await target.put("aaaa");
    await target.put("cccc");
    state.log.length = 0;

    const result = await syncStores(source, target);
    assert.deepEqual(result.plan.copyFiles, [same.hash]);
    const writes = state.log.filter((call) => /^(put|putStream):/.test(call));
    assert.deepEqual(writes, [`putStream:${same.hash}`]);
    assert.ok(state.log.includes(`has:${held.hash}`));
    assert.equal(state.log.filter((call) => call.startsWith("stat:")).length, 0);
    assert.equal(await readText(target, same.hash), "bbbb");
  });

  it("copies entries and files between file stores on disk and back", async () => {
    const onDisk = async () => {
      const dir = await tempDir("sync-file-");
      dirs.push(dir);
      return openBlobStore(pathToFileURL(dir).href, { adapters: [fileAdapter] });
    };
    const { source, named, unnamed } = await seed();
    const middle = await onDisk();
    const last = await onDisk();
    await syncStores(source, middle);
    const result = await syncStores(middle, last);
    assert.deepEqual(result.plan.copyEntries, [named.id, unnamed.id].sort());
    assert.deepEqual(await openFiles(last).get(named.id), named);
    assert.equal(await readText(last, unnamed.hash), "unnamed bytes");
    const again = await syncStores(last, await plain(), { dryRun: true });
    assert.deepEqual(again.plan.copyFiles, [named.hash, unnamed.hash].sort());
  });

  it("copies blobs of a store used only by hash", async () => {
    const source = await plain();
    const one = await source.put("one");
    const two = await source.put("two");
    const target = await plain();
    const result = await syncStores(source, target);
    assert.deepEqual(result.plan.copyFiles, [one, two].sort());
    assert.deepEqual(result.plan.copyEntries, []);
    assert.equal(await readText(target, one), "one");
    assert.equal(await readText(target, two), "two");
  });

  it("copies nothing and fails unsupported when the target keeps no records", async () => {
    const { source } = await seed();
    const { store: target } = await spied({ records: false });
    await assert.rejects(syncStores(source, target), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unsupported");
      return true;
    });
    assert.deepEqual(await blobsOf(target), []);
  });
});

describe("syncStores mirror", () => {
  it("leaves extra target entries and files alone by default", async () => {
    const { source } = await seed();
    const target = await plain();
    const extra = await openFiles(target).put("only on target", { name: "extra" });
    const stray = await target.put("stray");
    const result = await syncStores(source, target);
    assert.deepEqual(result.plan.removeEntries, []);
    assert.deepEqual(result.plan.removeFiles, []);
    assert.ok((await entryIds(target)).includes(extra.id));
    assert.equal(await target.has(extra.hash), true);
    assert.equal(await target.has(stray), true);
  });

  it("mirror removes target entries and files the source lacks", async () => {
    const { source, named, unnamed } = await seed();
    const target = await plain();
    const extra = await openFiles(target).put("only on target", { name: "extra" });
    const stray = await target.put("stray");
    await sleep(5);
    const result = await syncStores(source, target, { mirror: true });
    assert.deepEqual(result.plan.removeEntries, [extra.id]);
    assert.deepEqual(result.plan.removeFiles, [extra.hash, stray].sort());
    assert.deepEqual(await entryIds(target), [named.id, unnamed.id].sort());
    assert.equal(await target.has(extra.hash), false);
    assert.equal(await target.has(stray), false);
    assert.equal(await target.has(named.hash), true);
    assert.equal(await target.has(unnamed.hash), true);
  });

  it("mirror refuses an empty source unless told otherwise", async () => {
    const source = await plain();
    const target = await plain();
    await openFiles(target).put("kept", { name: "k" });
    await target.put("stray");
    const before = await snapshot(target);
    await assert.rejects(syncStores(source, target, { mirror: true }), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "invalid_input");
      assert.equal((error.details as { option?: string }).option, "allowEmptySource");
      return true;
    });
    assert.deepEqual(await snapshot(target), before);

    await sleep(5);
    await syncStores(source, target, { mirror: true, allowEmptySource: true });
    assert.deepEqual(await snapshot(target), { keys: [], blobs: [] });
  });

  it("mirror never removes a file another entry still uses", async () => {
    const source = await plain();
    const kept = await openFiles(source).put("shared bytes", { name: "a" });
    const target = await plain();
    await syncStores(source, target);
    const twin = await openFiles(target).put("shared bytes", { name: "b" });
    assert.equal(twin.hash, kept.hash);
    await sleep(5);
    const result = await syncStores(source, target, { mirror: true });
    assert.deepEqual(result.plan.removeEntries, [twin.id]);
    assert.deepEqual(result.plan.removeFiles, []);
    assert.deepEqual(await entryIds(target), [kept.id]);
    assert.equal(await readText(target, kept.hash), "shared bytes");
  });
});

describe("syncStores dry run", () => {
  for (const mirror of [false, true]) {
    it(`dry run returns the plan the real run follows and changes nothing (mirror ${mirror})`, async () => {
      const { source } = await seed();
      const target = await plain();
      await openFiles(target).put("only on target", { name: "extra" });
      await target.put("stray");
      await sleep(5);
      const before = await snapshot(target);

      const dry = await syncStores(source, target, { mirror, dryRun: true });
      assert.equal(dry.dryRun, true);
      assert.deepEqual(await snapshot(target), before);
      assert.ok(dry.plan.copyEntries.length > 0);
      assert.equal(dry.plan.removeEntries.length > 0, mirror);

      const real = await syncStores(source, target, { mirror });
      assert.equal(real.dryRun, false);
      assert.deepEqual(real.plan, dry.plan);

      const after = await syncStores(source, target, { mirror, dryRun: true });
      assert.deepEqual(after.plan, {
        copyFiles: [],
        copyEntries: [],
        removeEntries: [],
        removeFiles: [],
      });
    });
  }
});

describe("syncStores interrupted", () => {
  it("stores files before entries and a second run finishes after a stop at every call", async () => {
    const { source, named, unnamed } = await seed();
    const extra = await source.put("blob only");
    let stops = 0;
    for (let failAt = 1; ; failAt++) {
      const { store: target, state } = await spied();
      state.failAt = failAt;
      let stopped = false;
      try {
        await syncStores(source, target);
      } catch (error) {
        assert.match((error as Error).message, /interrupted/);
        stopped = true;
      }
      state.failAt = Number.POSITIVE_INFINITY;

      const fileWrites = state.log
        .map((call, index) => (/^(put|putStream):/.test(call) ? index : -1))
        .filter((index) => index >= 0);
      const firstRecord = state.log.findIndex((call) => call.startsWith("records.put"));
      if (firstRecord >= 0) for (const index of fileWrites) assert.ok(index < firstRecord);

      const files = openFiles(target);
      for (const id of await entryIds(target)) {
        const entry = await files.get(id);
        assert.equal(await target.has(entry.hash), true, `entry ${id} lacks its file`);
      }
      if (!stopped) {
        assert.deepEqual(await entryIds(target), [named.id, unnamed.id].sort());
        break;
      }
      stops++;
      const second = await syncStores(source, target);
      assert.equal(second.dryRun, false);
      assert.deepEqual(await entryIds(target), [named.id, unnamed.id].sort());
      for (const hash of [named.hash, unnamed.hash, extra])
        assert.equal(await target.has(hash), true);
      const rest = await syncStores(source, target, { dryRun: true });
      assert.deepEqual(rest.plan, {
        copyFiles: [],
        copyEntries: [],
        removeEntries: [],
        removeFiles: [],
      });
      assert.deepEqual(await files.get(named.id), named);
    }
    assert.ok(stops >= 5);
  });
});
