import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
} from "../src/core.ts";
import { type RecordStore, recordsOf } from "../src/blob-store-core.ts";

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

/** An id whose tid dates it at `time`, as `put` makes them. */
const idAt = (time: number) =>
  `${(36 ** 9 - 1 - time).toString(36).padStart(9, "0")}-0000000000000000`;

function counting() {
  const gets = { count: 0 };
  const adapter: StoreAdapter = {
    scheme: memoryAdapter.scheme,
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const records = backend.records as RecordStore;
      const wrapped = new Proxy(records, {
        get(target, name) {
          const member = Reflect.get(target, name);
          if (typeof member !== "function") return member;
          return (...args: unknown[]) => {
            if (name === "get") gets.count++;
            return member.apply(target, args);
          };
        },
      });
      return new Proxy(backend, {
        get(target, name, receiver) {
          return name === "records" ? wrapped : Reflect.get(target, name, receiver);
        },
      }) as StoreBackend;
    },
  };
  return { adapter, gets };
}

describe("sweep checkMarkers", () => {
  it("reports and removes markers with no entry, only those older than the window", async () => {
    const { adapter, gets } = counting();
    const store = await openBlobStore("memory:", { adapters: [adapter] });
    const files = openFiles(store);
    const records = recordsOf(store) as RecordStore;
    const used = await files.put("has an entry", { name: "a/used" });
    const old = await store.put("old orphan");
    const recent = await store.put("recent orphan");
    const oldId = idAt(Date.now() - 600_000);
    await records.put(`hashes/${old}/zzzzzzzzz/${oldId}`, new Uint8Array(0));
    await new Promise((resolve) => setTimeout(resolve, 120));
    const recentId = idAt(Date.now());
    await records.put(`hashes/${recent}/zzzzzzzzz/${recentId}`, new Uint8Array(0));
    const window = { keepWrittenWithinMs: 100 };

    assert.deepEqual(await all(files.sweep(window)), []);

    gets.count = 0;
    const found = await all(files.sweep({ ...window, checkMarkers: true }));
    assert.deepEqual(
      found.map((finding) => [finding.kind, finding.hash, finding.deleted]),
      [
        ["orphan", old, false],
        ["unused", old, false],
      ],
    );
    assert.equal(gets.count, 2);
    assert.equal((await all(files.withHash(old))).length, 1);

    const removed = await all(files.sweep({ ...window, checkMarkers: true, delete: true }));
    assert.deepEqual(
      removed.map((finding) => [finding.kind, finding.hash, finding.deleted]),
      [
        ["orphan", old, true],
        ["unused", old, true],
      ],
    );
    assert.equal(await store.has(old), false);
    assert.equal(await store.has(recent), true);
    assert.equal(await store.has(used.hash), true);
    assert.equal((await all(files.withHash(recent))).length, 1);
    assert.equal((await files.get(used.id)).name, "a/used");
    assert.deepEqual(await all(files.sweep(window)), []);
  });
});
