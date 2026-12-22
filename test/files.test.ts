import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordsOf } from "../src/blob-store-core.ts";
import {
  type BlobStore,
  type FileStore,
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
} from "../src/core.ts";

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const bytes = (text: string) => new TextEncoder().encode(text);

async function open() {
  const store = await openBlobStore("memory:");
  return { store, files: openFiles(store) };
}

const refuses = (promise: Promise<unknown>, kind = "invalid_input") =>
  assert.rejects(promise, (error: { kind?: string }) => error.kind === kind);

async function allKeys(store: BlobStore): Promise<string[]> {
  const records = recordsOf(store);
  assert.ok(records);
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await records.list("", cursor === undefined ? {} : { cursor });
    keys.push(...page.keys);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return keys;
}

describe("files", () => {
  it("put returns an entry, repeats add entries and the store lists only hashes", async () => {
    const { store, files } = await open();
    const expiresAt = new Date(Date.now() + 60_000);
    const first = await files.put(bytes("hello"), {
      name: "docs/hello.txt",
      contentType: "text/plain",
      metadata: { a: "b" },
      expiresAt,
    });
    assert.equal(first.hash, await store.put(bytes("hello")));
    assert.equal(first.size, 5);
    assert.equal(first.contentType, "text/plain");
    assert.deepEqual(first.metadata, { a: "b" });
    assert.equal(first.expiresAt?.getTime(), expiresAt.getTime());
    assert.deepEqual(await files.get(first.id), first);
    const second = await files.put(bytes("hello"), { name: "docs/hello.txt" });
    assert.notEqual(second.id, first.id);
    assert.equal((await all(files.byName("docs/hello.txt"))).length, 2);
    const listed: string[] = [];
    for await (const hash of store.list?.() ?? []) listed.push(hash);
    assert.deepEqual(listed, [first.hash]);
    assert.deepEqual(await store.get(first.hash), bytes("hello"));
  });

  it("reads by id, by name, by prefix, by pattern and by hash", async () => {
    const { files } = await open();
    const a1 = await files.put(bytes("one"), { name: "photos/cat.jpg" });
    const a2 = await files.put(bytes("two"), { name: "photos/cat.jpg" });
    const b = await files.put(bytes("one"), { name: "photos/dog.png" });
    const c = await files.put(bytes("three"), { name: "notes.txt" });
    const loose = await files.put(bytes("four"));
    await refuses(files.get("photos/cat.jpg"));
    await refuses(files.get(a1.id.slice(0, 26) + "/Photos"));
    assert.deepEqual((await files.get(loose.id)).name, undefined);
    assert.deepEqual(
      (await all(files.byName("photos/cat.jpg"))).map((e) => e.id),
      [a2.id, a1.id],
    );
    assert.equal((await files.latest("photos/cat.jpg"))?.id, a2.id);
    assert.equal(await files.latest("nothing"), undefined);
    assert.deepEqual(
      (await all(files.find({ prefix: "photos/" }))).map((e) => e.id).sort(),
      [a1.id, a2.id, b.id].sort(),
    );
    assert.equal((await all(files.find({ prefix: "pho" }))).length, 3);
    assert.equal((await all(files.find({ prefix: "" }))).length, 4);
    assert.deepEqual(
      (await all(files.find({ pattern: "photos/*.jpg" }))).map((e) => e.id),
      [a2.id, a1.id],
    );
    assert.deepEqual(
      (await all(files.find({ pattern: "photos/???.png" }))).map((e) => e.id),
      [b.id],
    );
    assert.deepEqual(
      (await all(files.find({ pattern: "*.txt" }))).map((e) => e.id),
      [c.id],
    );
    const refs = await all(files.withHash(a1.hash));
    assert.deepEqual(refs.map((r) => r.id).sort(), [a1.id, b.id].sort());
    assert.equal(refs.find((r) => r.id === b.id)?.name, "photos/dog.png");
  });

  it("remove takes ids, removeName takes a name and erase deletes the blob only when unused", async () => {
    const { store, files } = await open();
    const a = await files.put(bytes("same"), { name: "a" });
    const b = await files.put(bytes("same"), { name: "b" });
    const c = await files.put(bytes("other"), { name: "b" });
    await refuses(files.remove("a"));
    assert.equal(await files.remove(a.id), true);
    assert.equal(await files.remove(a.id), false);
    assert.equal(await store.has(a.hash), true);
    assert.deepEqual(await files.erase(b.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: true,
    });
    assert.equal(await store.has(a.hash), false);
    const d = await files.put(bytes("same"), { name: "d" });
    const e = await files.put(bytes("same"), { name: "e" });
    assert.deepEqual(await files.erase(d.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: false,
    });
    assert.equal(await store.has(e.hash), true);
    assert.equal(await files.removeName("b"), 1);
    assert.equal((await all(files.byName("b"))).length, 0);
    assert.equal(
      await files.get(c.id).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.equal(await files.removeName("b"), 0);
  });

  it("keeps names case-sensitive and refuses bad names", async () => {
    const { store, files } = await open();
    const lower = await files.put(bytes("x"), { name: "Readme" });
    const upper = await files.put(bytes("y"), { name: "README" });
    assert.equal((await all(files.byName("Readme")))[0]?.id, lower.id);
    assert.equal((await all(files.byName("README")))[0]?.id, upper.id);
    await files.put(bytes("z"), { name: "Ünï/.hid den" });
    assert.equal((await files.latest("Ünï/.hid den"))?.name, "Ünï/.hid den");
    for (const key of await allKeys(store)) assert.equal(key, key.toLowerCase());
    for (const name of [
      "",
      "a".repeat(241),
      "x/".repeat(450) + "y",
      "../x",
      "a/../b",
      "/a",
      "a/",
      "a//b",
      ".",
      "a\0b",
      "a\ud800",
    ])
      await refuses(files.put(bytes("n"), { name }));
    await refuses(files.put(bytes("n"), { metadata: { a: 1 } as never }));
    await refuses(files.put(bytes("n"), { expiresAt: new Date("x") }));
    await refuses(files.put(bytes("n"), { replaces: "photos/cat.jpg" }));
  });

  it("fails unsupported on a store without records", async () => {
    const adapter: StoreAdapter = {
      scheme: "memory",
      async open(uri, context) {
        const { records: _, ...backend } = await memoryAdapter.open(uri, context);
        return backend as StoreBackend;
      },
    };
    const files = openFiles(await openBlobStore("memory:", { adapters: [adapter] }));
    await refuses(files.put(bytes("a")), "unsupported");
    await refuses(files.get("x"), "unsupported");
  });

  it("sweep reports expired entries and unused blobs, and resumes", async () => {
    const { store, files } = await open();
    const live = await files.put(bytes("live"), { name: "live" });
    const gone = await files.put(bytes("gone"), {
      name: "gone",
      expiresAt: new Date(Date.now() - 1000),
    });
    const orphan = await store.put(bytes("orphan"));
    const spared = await store.put(bytes("spared"));
    const options = { keepWrittenWithinMs: 0, keep: new Set([spared]) };
    const found = [];
    for await (const f of files.sweep(options)) found.push(f);
    assert.deepEqual(
      found.map((f) => `${f.kind}:${f.hash}`).sort(),
      [`expired:${gone.hash}`, `unused:${gone.hash}`, `unused:${orphan}`].sort(),
    );
    assert.ok(found.every((f) => !f.deleted));
    const last = found.at(-1);
    assert.ok(last);
    const rest = [];
    for await (const f of files.sweep({ ...options, after: last.hash })) rest.push(f.hash);
    assert.ok(rest.every((hash) => hash > last.hash));
    for await (const _ of files.sweep({ ...options, delete: true })) {
    }
    assert.equal(await store.has(orphan), false);
    assert.equal(await store.has(gone.hash), false);
    assert.equal(await store.has(spared), true);
    assert.equal(await store.has(live.hash), true);
    assert.equal(await all(files.withHash(gone.hash)).then((r) => r.length), 0);
    let again = 0;
    for await (const _ of files.sweep({ keepWrittenWithinMs: 0, keep: () => true })) again++;
    assert.equal(again, 0);
  });
});

interface Faults {
  calls: number;
  failAt: number;
  controller?: AbortController;
}

function faulting(faults: Faults): StoreAdapter {
  const wrap = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(object, name, receiver) {
        const member = Reflect.get(object, name, receiver);
        if (typeof member !== "function") return member;
        if (typeof name === "string" && /^(list|listEntries|getRange|share|uploadLink)/.test(name))
          return member.bind(object);
        return (...args: unknown[]) => {
          faults.calls++;
          if (faults.calls === faults.failAt) {
            if (faults.controller) faults.controller.abort();
            else throw new Error("injected");
          }
          return member.apply(object, args);
        };
      },
    });
  return {
    scheme: "memory",
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const wrapped = wrap(backend);
      return new Proxy(wrapped, {
        get: (object, name, receiver) =>
          name === "records" && backend.records
            ? wrap(backend.records)
            : Reflect.get(object, name, receiver),
      });
    },
  };
}

describe("files replaces", () => {
  for (const mode of ["throw", "abort"] as const) {
    it(`never leaves the name without an entry (${mode} at each step)`, async () => {
      let sawSuccess = false;
      for (let step = 1; step < 40 && !sawSuccess; step++) {
        const faults: Faults = { calls: 0, failAt: 0 };
        const store = await openBlobStore("memory:", { adapters: [faulting(faults)] });
        const files: FileStore = openFiles(store);
        const old = await files.put(bytes("old"), { name: "doc" });
        faults.calls = 0;
        faults.failAt = step;
        faults.controller = mode === "abort" ? new AbortController() : undefined;
        let outcome: "ok" | "failed" = "ok";
        try {
          await files.put(bytes("new"), {
            name: "doc",
            replaces: old.id,
            signal: faults.controller?.signal,
          });
        } catch {
          outcome = "failed";
        }
        faults.failAt = 0;
        faults.controller = undefined;
        await new Promise((resolve) => setImmediate(resolve));
        const entries = await all(files.byName("doc"));
        assert.ok(entries.length >= 1, `step ${step}: name lost`);
        for (const entry of entries) assert.equal(await store.has(entry.hash), true);
        if (outcome === "ok") {
          sawSuccess = true;
          assert.deepEqual(
            entries.map((e) => e.hash),
            [await store.put(bytes("new"))],
          );
        }
      }
      assert.ok(sawSuccess);
    });
  }
});

describe("files put whose entry write fails after it landed", () => {
  const landing = (failRemove: boolean): StoreAdapter => ({
    scheme: "memory",
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const inner = backend.records;
      assert.ok(inner);
      const records = {
        ...inner,
        get: inner.get.bind(inner),
        list: inner.list.bind(inner),
        async put(key: string, body: Uint8Array, options?: { signal?: AbortSignal }) {
          await inner.put(key, body, options);
          if (!key.startsWith("hashes/")) throw new Error("timed out after the store took it");
        },
        async remove(key: string, options?: { signal?: AbortSignal }) {
          if (failRemove && !key.startsWith("hashes/")) throw new Error("remove failed");
          return inner.remove(key, options);
        },
      };
      return { ...backend, records } as StoreBackend;
    },
  });

  for (const failRemove of [false, true]) {
    it(`never leaves an entry without its marker (entry removal ${failRemove ? "fails" : "works"})`, async () => {
      const store = await openBlobStore("memory:", { adapters: [landing(failRemove)] });
      const files = openFiles(store);
      await assert.rejects(files.put(bytes("late"), { name: "doc" }));
      const keys = await allKeys(store);
      const markers = keys.filter((key) => key.startsWith("hashes/"));
      const entries = keys.filter((key) => !key.startsWith("hashes/"));
      if (failRemove) {
        assert.equal(entries.length, 1);
        assert.equal(markers.length, 1);
      } else {
        assert.deepEqual(keys, []);
      }
    });
  }
});

describe("files erase keeps a recent file", () => {
  it("keeps a freshly written file by default and deletes an old one", async () => {
    const { store, files } = await open();
    const fresh = await files.put(bytes("fresh"), { name: "fresh" });
    assert.deepEqual(await files.erase(fresh.id), { removed: true, fileDeleted: false });
    assert.equal(await store.has(fresh.hash), true);

    const old = await files.put(bytes("old"), { name: "old" });
    const later = Date.now() + 2 * 86_400_000;
    const realNow = Date.now;
    Date.now = () => later;
    try {
      assert.deepEqual(await files.erase(old.id), { removed: true, fileDeleted: true });
    } finally {
      Date.now = realNow;
    }
    assert.equal(await store.has(old.hash), false);
  });
});
