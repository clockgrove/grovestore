import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, it, type TestContext } from "node:test";
import {
  type FileStore,
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
  type StoreEntry,
  type SweepFinding,
} from "../src/core.ts";
import type { RecordListOptions, RecordStore } from "../src/blob-store-core.ts";

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const DAY = 86_400_000;
const bytes = (text: string) => new TextEncoder().encode(text);
const hashOf = (i: number) => i.toString(16).padStart(64, "0");
const tid = (n: number) => `${n.toString(36).padStart(9, "0")}-0000000000000000`;
const OLD = Date.now() - 3 * DAY;

/** Every fifth hash has an expired marker, every fifth after it a live one, the rest have a blob and no marker; each hash has a blob. */
const kindOf = (i: number) => (i % 5 === 0 ? "expired" : i % 5 === 1 ? "live" : "unused");
const markerOf = (i: number): string | undefined =>
  kindOf(i) === "unused"
    ? undefined
    : `hashes/${hashOf(i)}/${kindOf(i) === "expired" ? "000000001" : "zzzzzzzzz"}/${tid(i)}`;

function synthetic(total: number) {
  const seen = {
    recordStarts: [] as (string | undefined)[],
    afters: [] as (string | undefined)[],
    reads: 0,
    listPages: 0,
  };
  const forbid = () => {
    seen.reads++;
    throw new Error("an entry or blob was read");
  };
  const startOf = (after: string | undefined) =>
    after === undefined ? 0 : Number(BigInt(`0x${after}`) + 1n);
  const records: RecordStore = {
    put: forbid,
    get: forbid,
    remove: forbid,
    async list(prefix: string, options?: RecordListOptions) {
      if (!options?.cursor) seen.recordStarts.push(options?.after);
      seen.listPages++;
      const after = options?.cursor ?? options?.after;
      const limit = Math.min(options?.limit ?? 1000, 1000);
      let from = 0;
      let to = total;
      if (prefix.length > "hashes/".length) {
        const one = Number(BigInt(`0x${prefix.slice(7, 71)}`));
        from = one;
        to = one + 1;
      }
      if (after !== undefined) {
        const hash = after.slice(7, 71).padEnd(64, "0");
        from = Math.max(from, Number(BigInt(`0x${hash}`)));
      }
      const keys: string[] = [];
      for (let i = from; i < to; i++) {
        const key = markerOf(i);
        if (key === undefined || !key.startsWith(prefix) || (after !== undefined && key <= after))
          continue;
        if (keys.length === limit) return { keys, cursor: keys[keys.length - 1] };
        keys.push(key);
      }
      return { keys };
    },
  };
  const backend: StoreBackend = {
    records,
    resumesList: true,
    async describe() {
      return { identity: "synthetic", auth: "local" };
    },
    get: forbid,
    getStream: forbid,
    async has() {
      return true;
    },
    async *listEntries(options) {
      seen.afters.push(options?.after);
      for (let i = startOf(options?.after); i < total; i++)
        yield {
          hash: hashOf(i),
          identity: { modifiedAt: OLD, generation: "1" },
          size: 1,
        } as StoreEntry;
    },
    async *list(options) {
      for (let i = startOf(options?.after); i < total; i++) yield hashOf(i);
    },
  };
  const adapter: StoreAdapter = { scheme: "synth", open: async () => backend };
  return { adapter, seen };
}

async function openSynthetic(total: number) {
  const { adapter, seen } = synthetic(total);
  const store = await openBlobStore("synth://x", { adapters: [adapter] });
  return { files: openFiles(store), seen };
}

async function collect(files: FileStore, options: Parameters<FileStore["sweep"]>[0] = {}) {
  const out: SweepFinding[] = [];
  for await (const finding of files.sweep(options)) out.push(finding);
  return out;
}

const signature = (findings: SweepFinding[]) =>
  findings.map((f) => `${f.kind}:${f.hash}:${f.kind === "expired" ? f.entry.id : ""}`);

describe("files sweep over listings", () => {
  it("a sweep over a million entries keeps its memory flat and reads no entry", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const total = 1_000_000;
    const { files, seen } = await openSynthetic(total);
    const started = Date.now();
    const samples: number[] = [];
    let expired = 0;
    let unused = 0;
    let n = 0;
    for await (const finding of files.sweep()) {
      if (finding.kind === "expired") expired++;
      else unused++;
      if (++n % 100_000 === 0) {
        gc();
        samples.push(process.memoryUsage().heapUsed);
      }
    }
    assert.equal(expired, total / 5);
    assert.equal(unused, (total * 4) / 5);
    assert.equal(seen.reads, 0);
    assert.ok(samples.length >= 5);
    const growth = Math.max(...samples) - (samples[0] as number);
    assert.ok(growth < 32 * 1024 * 1024, `heap grew by ${growth} bytes`);
    assert.ok(Date.now() - started < 60_000);
  });

  it("splits by hash range and resumes after the last finding", async () => {
    const total = 5000;
    const { files, seen } = await openSynthetic(total);
    const full = await collect(files);
    assert.equal(full.length, total);

    const cuts = [0, 1234, 3001, total].map(hashOf);
    const shards: SweepFinding[] = [];
    for (let i = 0; i < 3; i++)
      shards.push(...(await collect(files, { from: cuts[i], before: cuts[i + 1] })));
    assert.deepEqual(signature(shards), signature(full));

    const first = await collect(files, { before: hashOf(100) });
    assert.deepEqual(signature(first), signature(full.slice(0, first.length)));
    const stop = full[999] as SweepFinding;
    const head: SweepFinding[] = [];
    for await (const finding of files.sweep()) {
      head.push(finding);
      if (head.length === 1000) break;
    }
    const rest = await collect(files, { after: stop.hash });
    assert.deepEqual(signature([...head, ...rest]), signature(full));
    assert.equal(seen.reads, 0);
  });

  it("an earlier checkpoint keeps both listings at the shard start", async () => {
    const { files, seen } = await openSynthetic(3000);
    await collect(files, { from: hashOf(2000), after: hashOf(10) });
    assert.deepEqual(seen.afters, [hashOf(1999)]);
    assert.deepEqual(seen.recordStarts, [`hashes/${hashOf(2000)}`]);
  });

  it("a shard lists blobs from its bound, not from the start", async () => {
    const { files, seen } = await openSynthetic(3000);
    await collect(files, { from: hashOf(2000), before: hashOf(2100) });
    assert.equal(seen.afters.at(-1), hashOf(1999));
    seen.afters.length = 0;
    await collect(files, { from: "ab" });
    assert.equal(seen.afters.at(-1), `aa${"f".repeat(62)}`);
    seen.afters.length = 0;
    await collect(files, { from: "00" });
    assert.deepEqual(seen.afters, [undefined]);
    seen.afters.length = 0;
    await collect(files, { from: hashOf(10), after: hashOf(50), before: hashOf(60) });
    assert.deepEqual(seen.afters, [hashOf(50)]);
  });

  it("withHash reads listings only", async () => {
    const { files, seen } = await openSynthetic(100);
    const refs = await all(files.withHash(hashOf(10)));
    assert.deepEqual(
      refs.map((r) => r.id),
      [tid(10)],
    );
    assert.deepEqual(await all(files.withHash(hashOf(12))), []);
    assert.equal(seen.reads, 0);
  });
});

describe("files sweep policy", () => {
  async function aged<T>(t: TestContext, run: () => Promise<T>) {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 2 * DAY });
    try {
      return await run();
    } finally {
      t.mock.timers.reset();
    }
  }

  it("reports expired entries and unused files, deletes only when told, and keeps what it must", async (t) => {
    const store = await openBlobStore("memory:");
    const files = openFiles(store);
    const past = new Date(Date.now() - 1000);
    const old = await aged(t, async () => ({
      unused: await store.put(bytes("old unused")),
      kept: await store.put(bytes("old kept")),
      used: await files.put(bytes("old used"), { name: "used.txt" }),
      expired: await files.put(bytes("old expired"), { name: "expired.txt", expiresAt: past }),
    }));
    const fresh = await store.put(bytes("fresh unused"));
    const keep = new Set([old.kept]);

    const reported = await collect(files, { keep });
    const shape = (list: SweepFinding[]) =>
      list.map((f) => `${f.kind} ${f.hash} ${f.deleted}`).sort();
    assert.deepEqual(
      shape(reported),
      [
        `expired ${old.expired.hash} false`,
        `unused ${old.expired.hash} false`,
        `unused ${old.unused} false`,
      ].sort(),
    );
    assert.ok(await store.has(old.unused));
    assert.equal((await files.get(old.expired.id)).id, old.expired.id);

    const deleted = await collect(files, { keep, delete: true });
    assert.equal(deleted.length, 3);
    assert.ok(deleted.every((f) => f.deleted));
    assert.equal(await store.has(old.unused), false);
    assert.ok(await store.has(fresh));
    assert.ok(await store.has(old.kept));
    assert.ok(await store.has(old.used.hash));
    await assert.rejects(
      files.get(old.expired.id),
      (e: { kind?: string }) => e.kind === "not_found",
    );
    assert.deepEqual(await all(files.withHash(old.expired.hash)), []);
    assert.equal((await files.get(old.used.id)).id, old.used.id);
  });

  it("a sweep that deletes cannot lose a file saved at the same moment", async (t) => {
    const content = bytes("racing content");
    for (let round = 0; round < 40; round++) {
      let step = 0;
      const delayAt = round % 8;
      const yields = Math.floor(round / 8) + 1;
      const calls: string[] = [];
      const adapter: StoreAdapter = {
        scheme: "memory",
        async open(uri, context) {
          const backend = await memoryAdapter.open(uri, context);
          const records = backend.records as RecordStore;
          const wrap =
            (name: string) =>
            async (...args: unknown[]) => {
              if (step++ % 8 === delayAt)
                for (let i = 0; i < yields; i++) await new Promise((r) => setImmediate(r));
              calls.push(name);
              return (records as never as Record<string, (...a: unknown[]) => unknown>)[name]?.(
                ...args,
              );
            };
          return {
            ...backend,
            records: {
              put: wrap("put"),
              get: wrap("get"),
              list: wrap("list"),
              remove: wrap("remove"),
            } as RecordStore,
          } as StoreBackend;
        },
      };
      const store = await openBlobStore("memory:", { adapters: [adapter] });
      const files = openFiles(store);
      await aged(t, () => store.put(content));
      const [, entry] = await Promise.all([
        collect(files, { delete: true }),
        files.put(content, { name: "racing.txt" }),
      ]);
      assert.ok(await store.has(entry.hash), `round ${round}: the blob is gone`);
      assert.deepEqual(await store.get(entry.hash), content);
      assert.deepEqual(await (await files.get(entry.id)).hash, entry.hash);
    }
  });
});
