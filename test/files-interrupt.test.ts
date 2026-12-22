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

/** Counts every records call and removeIf, and throws at the one numbered `failAt`. */
function faulty() {
  const state = { count: 0, failAt: Number.POSITIVE_INFINITY };
  const hit = () => {
    state.count++;
    if (state.count === state.failAt) throw new Error("interrupted");
  };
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
            hit();
            return member.apply(target, args);
          };
        },
      });
      return new Proxy(backend, {
        get(target, name, receiver) {
          if (name === "records") return wrapped;
          const member = Reflect.get(target, name, receiver);
          if (name !== "removeIf" || typeof member !== "function") return member;
          return (...args: unknown[]) => {
            hit();
            return member.apply(target, args);
          };
        },
      }) as StoreBackend;
    },
  };
  return { adapter, state };
}

type Op = "remove" | "erase" | "removeName";

async function run(op: Op, shared: boolean, failAt: number) {
  const { adapter, state } = faulty();
  const store = await openBlobStore("memory:", { adapters: [adapter] });
  const files = openFiles(store);
  const target = await files.put("same bytes", { name: "n/x" });
  const twin = await files.put("same bytes", { name: "n/y" });
  if (op === "removeName") await files.put("other bytes", { name: "n/x" });
  const call = () =>
    op === "remove"
      ? files.remove(target.id)
      : op === "erase"
        ? files.erase(target.id, { keepWrittenWithinMs: 0 })
        : files.removeName("n/x");
  if (op !== "removeName" && !shared) await files.remove(twin.id);
  state.count = 0;
  state.failAt = failAt;
  let interrupted = false;
  try {
    await call();
  } catch (error) {
    assert.match((error as Error).message, /interrupted/);
    interrupted = true;
  }
  state.failAt = Number.POSITIVE_INFINITY;
  const total = state.count;
  if (interrupted) await call();

  await assert.rejects(files.get(target.id), { kind: "not_found" });
  const records = recordsOf(store) as RecordStore;
  assert.deepEqual((await records.list("removing/")).keys, []);
  const refs = await all(files.withHash(target.hash));
  if (op === "removeName") {
    assert.deepEqual(await all(files.byName("n/x")), []);
    assert.equal(refs.length, 1);
  } else if (shared) {
    assert.deepEqual(
      refs.map((ref) => ref.id),
      [twin.id],
    );
    assert.equal(await store.has(target.hash), true);
  } else {
    assert.deepEqual(refs, []);
    assert.equal(await store.has(target.hash), op !== "erase");
  }
  return { interrupted, total };
}

describe("an interrupted removal", () => {
  const cases: [Op, boolean][] = [
    ["remove", true],
    ["remove", false],
    ["erase", true],
    ["erase", false],
    ["removeName", false],
  ];
  for (const [op, shared] of cases) {
    it(`${op}${op === "removeName" ? "" : shared ? " with another entry on the file" : " of the only entry"} finishes when called again after a stop at every step`, async () => {
      let covered = 0;
      for (let failAt = 1; ; failAt++) {
        const result = await run(op, shared, failAt);
        if (!result.interrupted) {
          assert.equal(covered, result.total);
          break;
        }
        covered++;
      }
      assert.ok(covered >= 5);
    });
  }
});
