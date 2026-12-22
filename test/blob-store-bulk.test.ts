import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  type BlobStore,
  type BulkResult,
  DEFAULT_BULK_CONCURRENCY,
  getFiles,
  hasMany,
  isStoreError,
  openBlobStore,
  putFiles,
  removeMany,
  runMany,
  StoreError,
} from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function collect<I, V>(
  results: AsyncIterable<BulkResult<I, V>>,
): Promise<BulkResult<I, V>[]> {
  const all: BulkResult<I, V>[] = [];
  for await (const r of results) all.push(r);
  return all;
}

const values = <I, V>(results: BulkResult<I, V>[]) =>
  results.map((r) => {
    assert.equal(r.ok, true);
    return (r as { value: V }).value;
  });

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function fileStore(): Promise<{ store: BlobStore; dir: string }> {
  const dir = await tempDir("bulk");
  dirs.push(dir);
  return { store: await openBlobStore(`file:${join(dir, "store")}`), dir };
}

async function* gen<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

describe("bulk calls", () => {
  it("putFiles takes an array and an async generator", async () => {
    const { store, dir } = await fileStore();
    const paths: string[] = [];
    for (const n of [1, 2, 3]) {
      const p = join(dir, `in-${n}`);
      await writeFile(p, `content ${n}`);
      paths.push(p);
    }
    const first = values(await collect(putFiles(store, paths)));
    const second = values(await collect(putFiles(store, gen(paths), { refresh: true })));
    assert.equal(new Set(first).size, 3);
    assert.deepEqual(first.sort(), second.sort());
    for (const hash of first) assert.equal(await store.has(hash), true);
  });

  it("getFiles writes each file", async () => {
    const { store, dir } = await fileStore();
    const a = await store.put(new TextEncoder().encode("alpha"));
    const b = await store.put(new TextEncoder().encode("beta"));
    const targets = [
      { hash: a, path: join(dir, "a.txt") },
      { hash: b, path: join(dir, "b.txt") },
    ];
    const results = await collect(getFiles(store, targets));
    assert.deepEqual(values(results).sort(), targets.map((t) => t.path).sort());
    assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "alpha");
    assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "beta");
  });

  it("hasMany takes list(), listEntries() and an array", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put(new TextEncoder().encode("one"));
    const missing = "0".repeat(64);
    assert.deepEqual(values(await collect(hasMany(store, store.list?.() ?? []))), [true]);
    assert.deepEqual(values(await collect(hasMany(store, store.listEntries?.() ?? []))), [true]);
    const mixed = await collect(hasMany(store, [hash, { hash: missing }]));
    assert.deepEqual(
      mixed.map((r) => r.ok && r.value),
      [true, false],
    );
  });

  it("removeMany takes list() straight in", async () => {
    const store = await openBlobStore("memory:");
    for (const t of ["a", "b", "c"]) await store.put(new TextEncoder().encode(t));
    const results = await collect(removeMany(store, store.list?.() ?? []));
    assert.equal(results.length, 3);
    for (const r of results) assert.deepEqual(r.ok && r.value, { status: "removed" });
    assert.equal((await collect(hasMany(store, store.list?.() ?? []))).length, 0);
  });
});

describe("bulk concurrency", () => {
  const fake = () => {
    const state = { inFlight: 0, max: 0 };
    const store = {
      async has() {
        state.max = Math.max(state.max, ++state.inFlight);
        await tick();
        state.inFlight--;
        return true;
      },
    };
    return { state, store };
  };
  const hashes = Array.from({ length: 40 }, (_, i) => String(i));

  it("defaults to 8 at once", async () => {
    const { state, store } = fake();
    assert.equal(DEFAULT_BULK_CONCURRENCY, 8);
    await collect(hasMany(store, hashes));
    assert.equal(state.max, 8);
  });

  it("takes concurrency to change it", async () => {
    const { state, store } = fake();
    await collect(hasMany(store, hashes, { concurrency: 3 }));
    assert.equal(state.max, 3);
  });

  it("rejects a concurrency that is not a positive integer", async () => {
    const { store } = fake();
    for (const concurrency of [0, 1.5, -1, Number.NaN]) {
      await assert.rejects(collect(hasMany(store, hashes, { concurrency })), (e) => {
        assert.ok(isStoreError(e));
        assert.equal(e.kind, "invalid_input");
        return true;
      });
    }
  });

  it("rejects inputs that are a string or not iterable with invalid_input", async () => {
    const { store } = fake();
    for (const inputs of [hashes[0], null, undefined, 42, {}] as unknown as string[][]) {
      await assert.rejects(collect(hasMany(store, inputs)), (e) => {
        assert.ok(isStoreError(e));
        assert.equal(e.kind, "invalid_input");
        return true;
      });
    }
  });

  it("pulls no further ahead than concurrency and keeps memory flat over 100,000 inputs", async () => {
    const total = 100_000;
    const concurrency = 8;
    let pulled = 0;
    let yielded = 0;
    function* inputs() {
      for (let i = 0; i < total; i++) {
        pulled++;
        yield String(i);
      }
    }
    const store = { has: async () => true };
    gc();
    const before = process.memoryUsage().heapUsed;
    for await (const r of hasMany(store, inputs(), { concurrency })) {
      assert.equal(r.ok, true);
      yielded++;
      assert.ok(pulled - (yielded - 1) <= concurrency, "pulled ahead");
    }
    assert.equal(yielded, total);
    gc();
    assert.ok(process.memoryUsage().heapUsed - before < 16 * 1024 * 1024);
  });
});

describe("bulk results", () => {
  it("gives each input its own result or typed error", async () => {
    const { store, dir } = await fileStore();
    const good = await store.put(new TextEncoder().encode("good"));
    const targets = [
      { hash: good, path: join(dir, "good.txt") },
      { hash: "not-a-hash", path: join(dir, "bad.txt") },
      { hash: "1".repeat(64), path: join(dir, "missing.txt") },
    ];
    const results = await collect(getFiles(store, targets, { concurrency: 1 }));
    const byHash = new Map(results.map((r) => [r.input.hash, r]));
    assert.equal(byHash.get(good)?.ok, true);
    const bad = byHash.get("not-a-hash");
    assert.ok(bad && !bad.ok && bad.error.kind === "invalid_input");
    const gone = byHash.get("1".repeat(64));
    assert.ok(gone && !gone.ok && gone.error.kind === "not_found");
  });

  it("stopOnError rejects with the first failure and starts nothing more", async () => {
    const started: number[] = [];
    const aborted: boolean[] = [];
    const work = async (n: number, { signal }: { signal: AbortSignal }) => {
      started.push(n);
      if (n === 0) throw new StoreError("not_found", "gone");
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      aborted.push(signal.aborted);
      return n;
    };
    await assert.rejects(
      collect(runMany([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], work, { concurrency: 3, stopOnError: true })),
      (e) => isStoreError(e) && e.kind === "not_found",
    );
    assert.ok(started.length <= 3);
    assert.deepEqual(
      aborted,
      started.slice(1).map(() => true),
    );
  });

  it("ends the iteration on an error that is not a StoreError", async () => {
    const boom = new Error("boom");
    await assert.rejects(
      collect(
        runMany([1, 2, 3], async (n) => {
          if (n === 2) throw boom;
          return n;
        }),
      ),
      (e) => e === boom,
    );
  });
});

describe("bulk cancellation", () => {
  it("a signal stops new work and ends running calls", async () => {
    const controller = new AbortController();
    const started: number[] = [];
    const seen: boolean[] = [];
    const work = async (n: number, { signal }: { signal: AbortSignal }) => {
      started.push(n);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      seen.push(signal.aborted);
      throw signal.reason;
    };
    const run = collect(
      runMany([1, 2, 3, 4, 5, 6], work, { concurrency: 2, signal: controller.signal }),
    );
    await tick();
    const reason = new Error("stop");
    controller.abort(reason);
    await assert.rejects(run, (e) => e === reason);
    assert.deepEqual(started, [1, 2]);
    assert.deepEqual(seen, [true, true]);
  });

  it("a signal aborted before the call rejects before any work", async () => {
    const controller = new AbortController();
    controller.abort(new Error("early"));
    let calls = 0;
    const store = {
      async has() {
        calls++;
        return true;
      },
    };
    await assert.rejects(
      collect(hasMany(store, ["a"], { signal: controller.signal })),
      (e) => e === controller.signal.reason,
    );
    assert.equal(calls, 0);
  });

  it("a consumer break ends running calls and returns the input iterator", async () => {
    let returned = false;
    let ended = 0;
    function* inputs() {
      try {
        for (let i = 0; i < 100; i++) yield i;
      } finally {
        returned = true;
      }
    }
    const work = async (n: number, { signal }: { signal: AbortSignal }) => {
      if (n === 0) return n;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      ended++;
      return n;
    };
    for await (const _ of runMany(inputs(), work, { concurrency: 4 })) break;
    assert.equal(returned, true);
    assert.equal(ended, 3);
  });
});

describe("removeMany conditions", () => {
  const enc = (t: string) => new TextEncoder().encode(t);

  it("notWrittenAfter keeps a newer blob and removes an older one", async () => {
    const store = await openBlobStore("memory:");
    const old = await store.put(enc("old"));
    await new Promise((r) => setTimeout(r, 20));
    const cutoff = Date.now();
    await new Promise((r) => setTimeout(r, 20));
    const fresh = await store.put(enc("fresh"));
    const results = await collect(
      removeMany(store, [old, fresh], { condition: { notWrittenAfter: cutoff } }),
    );
    const by = new Map(results.map((r) => [r.input, r.ok && r.value]));
    assert.deepEqual(by.get(old), { status: "removed" });
    assert.deepEqual(by.get(fresh), { status: "kept", reason: "newer" });
  });

  it("takes a per-input unchangedSince from listEntries", async () => {
    const store = await openBlobStore("memory:");
    await store.put(enc("x"));
    await store.put(enc("y"));
    const entries = [];
    for await (const e of store.listEntries?.() ?? []) entries.push(e);
    const targets = entries.map((e) => ({
      hash: e.hash,
      condition: { unchangedSince: e.identity },
    }));
    const results = await collect(removeMany(store, targets));
    for (const r of results) assert.deepEqual(r.ok && r.value, { status: "removed" });
    assert.equal((await collect(hasMany(store, store.list?.() ?? []))).length, 0);
  });

  it("maps a missing blob to kept without a condition", async () => {
    const store = await openBlobStore("memory:");
    const r = (await collect(removeMany(store, ["2".repeat(64)])))[0];
    assert.ok(r);
    assert.deepEqual(r.ok && r.value, { status: "kept", reason: "missing" });
  });

  it("rejects unsupported on a readonly store", async () => {
    const store = (await openBlobStore("memory:")).readonly();
    await assert.rejects(
      collect(removeMany(store as never, ["a"])),
      (e) => isStoreError(e) && e.kind === "unsupported",
    );
  });
});
