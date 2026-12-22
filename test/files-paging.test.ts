import assert from "node:assert/strict";
import { describe, it } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import {
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
} from "../src/core.ts";
import type { RecordStore } from "../src/blob-store-core.ts";

v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;

const PAGE = 1000;
const NAME = "data";
const HASH = "ab".repeat(32);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const tidOf = (i: number) =>
  `${i.toString(36).padStart(9, "0")}-${i.toString(36).padStart(16, "0")}`;
const indexOf = (key: string) =>
  Number.parseInt(key.slice(key.lastIndexOf("/") + 1, key.lastIndexOf("/") + 10), 36);

interface Fake {
  adapter: StoreAdapter;
  lists: number;
  gets: number;
  listed: number;
  yielded: number;
  inFlight: number;
  maxInFlight: number;
  maxAhead: number;
  delay: (key: string) => Promise<void>;
}

/** A store whose records list `total` synthetic keys under any names/ or hashes/ prefix, kept nowhere. */
function synthetic(total: number): Fake {
  const state: Fake = {
    lists: 0,
    gets: 0,
    listed: 0,
    yielded: 0,
    inFlight: 0,
    maxInFlight: 0,
    maxAhead: 0,
    delay: tick,
    adapter: undefined as unknown as StoreAdapter,
  };
  const keyOf = (prefix: string, i: number) =>
    prefix.startsWith("names/") ? `names/${NAME}/@/${tidOf(i)}` : `${prefix}zzzzzzzzz/${tidOf(i)}`;
  const records: RecordStore = {
    async put() {},
    async remove() {},
    async list(prefix, options) {
      state.lists++;
      options?.signal?.throwIfAborted();
      await tick();
      const from = options?.cursor === undefined ? 0 : Number(options.cursor);
      const to = Math.min(total, from + Math.min(options?.limit ?? PAGE, PAGE));
      const keys: string[] = [];
      for (let i = from; i < to; i++) keys.push(keyOf(prefix, i));
      state.listed += keys.length;
      state.maxAhead = Math.max(state.maxAhead, state.listed - state.yielded);
      return to < total ? { keys, cursor: String(to) } : { keys };
    },
    async get(key, options) {
      state.gets++;
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        await state.delay(key);
        options?.signal?.throwIfAborted();
        const i = indexOf(key);
        return new TextEncoder().encode(
          JSON.stringify({
            id: `${tidOf(i)}/${NAME}`,
            name: NAME,
            hash: HASH,
            size: i,
            storedAt: new Date(1_700_000_000_000 + i).toISOString(),
          }),
        );
      } finally {
        state.inFlight--;
      }
    },
  };
  state.adapter = {
    scheme: memoryAdapter.scheme,
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      return new Proxy(backend, {
        get(target, name, receiver) {
          if (name === "records") return records;
          const member = Reflect.get(target, name, receiver);
          return typeof member === "function" ? member.bind(target) : member;
        },
      }) as StoreBackend;
    },
  };
  return state;
}

async function open(total: number) {
  const fake = synthetic(total);
  const store = await openBlobStore("memory:", { adapters: [fake.adapter] });
  return { fake, files: openFiles(store) };
}

describe("files paging", () => {
  it("streams 100,000 matches in order, 8 reads at a time, with flat memory", async () => {
    const total = 100_000;
    const { fake, files } = await open(total);
    const heap: number[] = [];
    let n = 0;
    for await (const entry of files.byName(NAME)) {
      assert.equal(entry.size, n, "listing order");
      fake.yielded = ++n;
      if (n % 10_000 === 0) {
        gc();
        heap.push(process.memoryUsage().heapUsed);
      }
    }
    assert.equal(n, total);
    assert.equal(fake.lists, total / PAGE);
    assert.equal(fake.gets, total);
    assert.ok(fake.maxInFlight > 1 && fake.maxInFlight <= 8, `in flight ${fake.maxInFlight}`);
    assert.ok(fake.maxAhead <= PAGE + 8, `keys ahead of the reader ${fake.maxAhead}`);
    const spread = Math.max(...heap) - Math.min(...heap);
    assert.ok(spread < 16 * 2 ** 20, `heap varied by ${spread} bytes over ${heap.length} samples`);
  });

  it("find and withHash stream the same way", async () => {
    const total = 20_000;
    const found = await open(total);
    let n = 0;
    for await (const entry of found.files.find({ prefix: "dat" })) {
      assert.equal(entry.size, n++);
      found.fake.yielded = n;
    }
    assert.equal(n, total);
    assert.ok(found.fake.maxInFlight > 1 && found.fake.maxInFlight <= 8);
    assert.ok(found.fake.maxAhead <= PAGE + 8);

    const hashed = await open(total);
    let m = 0;
    for await (const ref of hashed.files.withHash(HASH)) {
      assert.equal(ref.id, `${tidOf(m++)}`);
      hashed.fake.yielded = m;
    }
    assert.equal(m, total);
    assert.equal(hashed.fake.gets, 0);
    assert.equal(hashed.fake.lists, total / PAGE);
    assert.ok(hashed.fake.maxAhead <= PAGE);
  });

  it("stopping early stops the requests", async () => {
    for (const start of [
      (files: ReturnType<typeof openFiles>) => files.byName(NAME),
      (files: ReturnType<typeof openFiles>) => files.find({ pattern: "d*" }),
    ]) {
      const { fake, files } = await open(100_000);
      let n = 0;
      for await (const _ of start(files)) if (++n === 5) break;
      assert.equal(fake.lists, 1);
      assert.ok(fake.gets <= 8 + 5, `gets ${fake.gets}`);
      const [lists, gets] = [fake.lists, fake.gets];
      for (let i = 0; i < 20; i++) await tick();
      assert.deepEqual([fake.lists, fake.gets], [lists, gets]);
    }

    const { fake, files } = await open(100_000);
    let n = 0;
    for await (const _ of files.withHash(HASH)) if (++n === 5) break;
    assert.equal(fake.lists, 1);
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(fake.lists, 1);
  });

  it("an aborted signal stops the iteration with an abort error", async () => {
    const { fake, files } = await open(100_000);
    const controller = new AbortController();
    let n = 0;
    await assert.rejects(
      async () => {
        for await (const _ of files.byName(NAME, { signal: controller.signal })) {
          if (++n === 3) controller.abort();
        }
      },
      { name: "AbortError" },
    );
    const gets = fake.gets;
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(fake.gets, gets);
    assert.equal(n, 3);
  });

  it("keeps listing order when reads finish out of order", async () => {
    const { fake, files } = await open(3000);
    fake.delay = async () => {
      for (let i = Math.floor(Math.random() * 6); i > 0; i--) await tick();
      if (Math.random() < 0.1) await new Promise((resolve) => setTimeout(resolve, 2));
    };
    let n = 0;
    for await (const entry of files.byName(NAME)) assert.equal(entry.size, n++);
    assert.equal(n, 3000);
    assert.ok(fake.maxInFlight > 1 && fake.maxInFlight <= 8);
  });

  it("a read that fails while it waits in the queue fails its turn, not the process", async () => {
    const { fake, files } = await open(50);
    fake.delay = async (key) => {
      if (indexOf(key) === 3) throw new Error("read failed");
      await tick();
    };
    const seen: number[] = [];
    await assert.rejects(async () => {
      for await (const entry of files.byName(NAME)) {
        seen.push(entry.size);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }, /read failed/);
    assert.deepEqual(seen, [0, 1, 2]);
    const gets = fake.gets;
    for (let i = 0; i < 20; i++) await tick();
    assert.equal(fake.gets, gets);
  });

  it("pages a real file store, and stopping early stops the requests", async () => {
    const root = await tempDir("files-paging");
    try {
      let lists = 0;
      let gets = 0;
      const counting: StoreAdapter = {
        scheme: fileAdapter.scheme,
        async open(uri, context) {
          const backend = await fileAdapter.open(uri, context);
          const records = new Proxy(backend.records as RecordStore, {
            get(target, name, receiver) {
              const member = Reflect.get(target, name, receiver);
              if (typeof member !== "function") return member;
              return (...args: unknown[]) => {
                if (name === "list") {
                  lists++;
                  const options = (args[1] ?? {}) as { limit?: number };
                  args[1] = { ...options, limit: Math.min(options.limit ?? 1000, 100) };
                } else if (name === "get") gets++;
                return member.apply(target, args);
              };
            },
          });
          return new Proxy(backend, {
            get(target, name, receiver) {
              if (name === "records") return records;
              const member = Reflect.get(target, name, receiver);
              return typeof member === "function" ? member.bind(target) : member;
            },
          }) as StoreBackend;
        },
      };
      const store = await openBlobStore(pathToFileURL(root).href, { adapters: [counting] });
      const files = openFiles(store);
      const ids: string[] = [];
      for (let i = 0; i < 250; i++)
        ids.push((await files.put(new TextEncoder().encode(`v${i}`), { name: NAME })).id);

      const seen: string[] = [];
      for await (const entry of files.byName(NAME)) seen.push(entry.id);
      assert.deepEqual(seen, ids.reverse());

      [lists, gets] = [0, 0];
      let n = 0;
      for await (const _ of files.byName(NAME)) if (++n === 5) break;
      assert.equal(lists, 1);
      assert.ok(gets <= 13, `gets ${gets}`);
      const [l, g] = [lists, gets];
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([lists, gets], [l, g]);
    } finally {
      await cleanup(root);
    }
  });
});
