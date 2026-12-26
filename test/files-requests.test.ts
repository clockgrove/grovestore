import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
} from "../src/core.ts";
import type { RecordStore } from "../src/blob-store-core.ts";

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const bytes = (text: string) => new TextEncoder().encode(text);

/** Wraps the memory backend: every backend and record call is counted, and a records page holds at most `page` keys. */
function counting(page: number): { adapter: StoreAdapter; calls: string[] } {
  const calls: string[] = [];
  const adapter: StoreAdapter = {
    scheme: memoryAdapter.scheme,
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const records = backend.records as RecordStore;
      const recordsProxy = new Proxy(records, {
        get(target, name) {
          const member = Reflect.get(target, name) as (...args: unknown[]) => Promise<unknown>;
          return (...args: unknown[]) => {
            calls.push(`records.${String(name)}`);
            if (name === "list") {
              const options = (args[1] ?? {}) as { limit?: number };
              args[1] = { ...options, limit: Math.min(options.limit ?? 1000, page) };
            }
            return member.apply(target, args);
          };
        },
      });
      return new Proxy(backend, {
        get(target, name, receiver) {
          if (name === "records") return recordsProxy;
          const member = Reflect.get(target, name, receiver);
          if (typeof member !== "function") return member;
          return (...args: unknown[]) => {
            calls.push(String(name));
            return member.apply(target, args);
          };
        },
      }) as StoreBackend;
    },
  };
  return { adapter, calls };
}

async function build(entries: number, page = 1000) {
  const { adapter, calls } = counting(page);
  const store = await openBlobStore("memory:", { adapters: [adapter] });
  const files = openFiles(store);
  for (let i = 0; i < entries; i++)
    await files.put(bytes(`filler ${i % Math.max(1, entries >> 1)}`), {
      name: `dir/${i % 50}/file`,
    });
  const probes = [];
  for (let i = 0; i < 3; i++)
    probes.push(await files.put(bytes("probe shared"), { name: "probe/report" }));
  const lone = await files.put(bytes("probe lone"), { name: "probe/lone" });
  const lone2 = await files.put(bytes("probe lone two"), { name: "probe/lone2" });
  return { files, calls, probes, lone, lone2, hash: probes[0]?.hash as string };
}

async function counts(entries: number) {
  const { files, calls, probes, lone, lone2, hash } = await build(entries);
  const count = async (run: () => Promise<unknown>) => {
    calls.length = 0;
    await run();
    return [...calls];
  };
  return {
    get: await count(() => files.get((probes[0] as { id: string }).id)),
    latest: await count(() => files.latest("probe/report")),
    withHash: await count(() => all(files.withHash(hash))),
    remove: await count(() => files.remove(lone.id)),
    erase: await count(() => files.erase(lone2.id, { keepWrittenWithinMs: 0 })),
  };
}

describe("files requests", () => {
  it("one file's work takes the same requests in a small and a large store", async () => {
    const small = await counts(20);
    const large = await counts(2000);
    assert.deepEqual(large, small);
    assert.deepEqual(small.get, ["records.get"]);
    assert.deepEqual(small.latest, ["records.list", "records.get"]);
    assert.deepEqual(small.withHash, ["records.list"]);
    assert.deepEqual(small.remove, [
      "records.get",
      "records.put",
      "records.remove",
      "records.remove",
      "records.remove",
    ]);
    assert.deepEqual(small.erase, [
      "records.get",
      "writeIdentity",
      "records.put",
      "records.remove",
      "records.remove",
      "records.list",
      "removeIf",
      "records.remove",
    ]);
  });

  it("withHash costs one list for each page of matches", async () => {
    const { files, calls } = await build(0, 10);
    const pageCost = async (matches: number, name: string) => {
      const hash = (await files.put(bytes(name), { name })).hash;
      for (let i = 1; i < matches; i++) await files.put(bytes(name), { name });
      calls.length = 0;
      const refs = await all(files.withHash(hash));
      assert.equal(refs.length, matches);
      return calls.filter((call) => call === "records.list").length;
    };
    assert.equal(await pageCost(5, "a"), 1);
    assert.equal(await pageCost(25, "b"), 3);
    assert.equal(await pageCost(45, "c"), 5);
  });
});
