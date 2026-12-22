import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  type BlobStore,
  type FileStore,
  type ImportFinding,
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  withRules,
} from "../src/core.ts";

interface Original {
  bytes: Uint8Array;
  etag: string;
  contentType?: string;
  metadata?: Record<string, string>;
}

class Fake {
  originals = new Map<string, Original>();
  reads: string[] = [];
  copies: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  unreadable = new Set<string>();
  beforeCopy?: (key: string) => void;
  pageSize = 2;

  add(key: string, text: string, extra: Partial<Original> = {}) {
    this.originals.set(key, { bytes: new TextEncoder().encode(text), etag: "e1", ...extra });
  }

  adapter(withOriginals = true): StoreAdapter {
    return {
      scheme: "memory",
      open: async (uri, context) => {
        const backend = (await memoryAdapter.open(uri, context)) as StoreBackend;
        if (!withOriginals) return backend;
        const identity = (o: Original) => ({ modifiedAt: 1, etag: o.etag });
        backend.originals = {
          list: async (prefix, options) => {
            const keys = [...this.originals.keys()].filter((k) => k.startsWith(prefix)).sort();
            const from = options?.cursor === undefined ? 0 : Number(options.cursor);
            const items = keys.slice(from, from + this.pageSize).map((key) => {
              const o = this.originals.get(key) as Original;
              return { key, size: o.bytes.length, identity: identity(o) };
            });
            const next = from + this.pageSize;
            return next < keys.length ? { items, cursor: String(next) } : { items };
          },
          read: async (key) => {
            this.reads.push(key);
            const o = this.originals.get(key);
            if (!o || this.unreadable.has(key)) throw new StoreError("not_found", "gone");
            this.inFlight++;
            this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
            const read = { identity: identity(o), size: o.bytes.length } as {
              identity: { modifiedAt: number; etag: string };
              size: number;
              contentType?: string;
              metadata?: Record<string, string>;
              stream: ReadableStream<Uint8Array>;
            };
            if (o.contentType) read.contentType = o.contentType;
            if (o.metadata) read.metadata = o.metadata;
            read.stream = new ReadableStream<Uint8Array>({
              pull: async (controller) => {
                await new Promise((resolve) => setTimeout(resolve, 10));
                controller.enqueue(o.bytes);
                controller.close();
                this.inFlight--;
              },
            });
            return read;
          },
          copy: async (key, id, hash) => {
            this.copies.push(key);
            this.beforeCopy?.(key);
            const o = this.originals.get(key);
            if (!o || o.etag !== id.etag) return "changed";
            await backend.put?.(hash, o.bytes);
            return "copied";
          },
        };
        return backend;
      },
    };
  }
}

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function open(fake: Fake, withOriginals = true) {
  const store: BlobStore = await openBlobStore("memory:", {
    adapters: [fake.adapter(withOriginals)],
  });
  const files: FileStore = openFiles(store);
  return { store, files };
}

const byKey = (findings: ImportFinding[]) => [...findings].sort((a, b) => (a.key < b.key ? -1 : 1));

describe("files importOriginals", () => {
  it("names entries after the keys with their type and metadata, and leaves the originals", async () => {
    const fake = new Fake();
    fake.add("docs/a.txt", "alpha", { contentType: "text/plain", metadata: { k: "v" } });
    fake.add("docs/b.txt", "beta");
    fake.add("other/c.txt", "gamma");
    const { store, files } = await open(fake);
    const found = byKey(await all(files.importOriginals({ prefix: "docs/" })));
    assert.deepEqual(
      found.map((f) => f.kind),
      ["imported", "imported"],
    );
    const [a, b] = found as Extract<ImportFinding, { kind: "imported" }>[];
    assert.equal(a?.entry.name, "docs/a.txt");
    assert.equal(a?.entry.hash, sha("alpha"));
    assert.equal(a?.entry.size, 5);
    assert.equal(a?.entry.contentType, "text/plain");
    assert.deepEqual(a?.entry.metadata, { k: "v" });
    assert.equal(a?.entry.expiresAt, undefined);
    assert.equal(b?.entry.contentType, undefined);
    assert.deepEqual(await store.get(sha("alpha")), new TextEncoder().encode("alpha"));
    assert.equal((await files.latest("docs/a.txt"))?.id, a?.entry.id);
    assert.equal(await files.latest("other/c.txt"), undefined);
    assert.equal(fake.originals.size, 3);
    assert.equal(fake.originals.get("docs/a.txt")?.etag, "e1");
  });

  it("dryRun plans and writes nothing", async () => {
    const fake = new Fake();
    fake.add("a", "alpha");
    fake.add("b", "beta");
    const { store, files } = await open(fake);
    const found = byKey(await all(files.importOriginals({ prefix: "", dryRun: true })));
    assert.deepEqual(found, [
      { kind: "planned", key: "a", size: 5 },
      { kind: "planned", key: "b", size: 4 },
    ]);
    assert.deepEqual(fake.reads, []);
    assert.deepEqual(fake.copies, []);
    assert.equal(await store.has(sha("alpha")), false);
    assert.equal((await all(files.find({ prefix: "" }))).length, 0);
    assert.equal(await files.latest("a"), undefined);
  });

  it("reports an original that changed before the copy and names nothing", async () => {
    const fake = new Fake();
    fake.add("a", "alpha");
    fake.add("b", "beta");
    fake.beforeCopy = (key) => {
      if (key === "a") fake.add("a", "alpha!", { etag: "e2" });
    };
    const { store, files } = await open(fake);
    const found = byKey(await all(files.importOriginals({ prefix: "" })));
    assert.deepEqual(
      found.map((f) => `${f.kind}:${f.key}`),
      ["changed:a", "imported:b"],
    );
    assert.equal(await files.latest("a"), undefined);
    assert.equal(await store.has(sha("alpha")), false);
  });

  it("reports a bad key and an unreadable original by themselves", async () => {
    const fake = new Fake();
    fake.add("good", "one");
    fake.add("bad//key", "two");
    fake.add("broken", "three");
    fake.add("fine", "four");
    fake.unreadable.add("broken");
    const { files } = await open(fake);
    const found = byKey(await all(files.importOriginals({ prefix: "" })));
    const kinds = Object.fromEntries(found.map((f) => [f.key, f.kind]));
    assert.deepEqual(kinds, {
      "bad//key": "failed",
      broken: "failed",
      good: "imported",
      fine: "imported",
    });
    const failed = found.filter((f) => f.kind === "failed");
    assert.deepEqual(
      failed.map((f) => f.error.kind),
      ["invalid_input", "not_found"],
    );
    assert.equal(fake.reads.includes("bad//key"), false);
  });

  it("works on at most `concurrency` originals at once", async () => {
    const fake = new Fake();
    for (let i = 0; i < 9; i++) fake.add(`f${i}`, `text ${i}`);
    const { files } = await open(fake);
    const found = await all(files.importOriginals({ prefix: "", concurrency: 2 }));
    assert.equal(found.length, 9);
    assert.ok(found.every((f) => f.kind === "imported"));
    assert.ok(fake.maxInFlight <= 2);
    assert.ok(fake.maxInFlight >= 2);
    await assert.rejects(
      all(files.importOriginals({ prefix: "", concurrency: 0 })),
      (e: { kind?: string }) => e.kind === "invalid_input",
    );
    await assert.rejects(
      all(files.importOriginals({ prefix: "a\0" })),
      (e: { kind?: string }) => e.kind === "invalid_input",
    );
  });

  it("carries on after an interruption without repeating finished files", async () => {
    const fake = new Fake();
    for (let i = 0; i < 6; i++) fake.add(`f${i}`, `text ${i}`);
    const { files } = await open(fake);
    const controller = new AbortController();
    const done: string[] = [];
    await assert.rejects(async () => {
      for await (const f of files.importOriginals({
        prefix: "",
        concurrency: 1,
        signal: controller.signal,
      })) {
        done.push(f.key);
        if (done.length === 2) controller.abort();
      }
    });
    assert.deepEqual(done, ["f0", "f1"]);
    fake.reads.length = 0;
    const found = await all(files.importOriginals({ prefix: "" }));
    assert.deepEqual(
      byKey(found).map((f) => `${f.kind}:${f.key}`),
      ["skipped:f0", "skipped:f1", "imported:f2", "imported:f3", "imported:f4", "imported:f5"],
    );
    assert.equal(fake.reads.includes("f0"), false);
    assert.equal(fake.reads.includes("f1"), false);
    assert.equal((await all(files.find({ prefix: "" }))).length, 6);
    for (let i = 0; i < 6; i++) assert.equal((await all(files.byName(`f${i}`))).length, 1);
  });

  it("redoes a file whose record is left without its entry", async () => {
    const fake = new Fake();
    fake.add("a", "alpha");
    const { files } = await open(fake);
    const [first] = await all(files.importOriginals({ prefix: "" }));
    assert.equal(first?.kind, "imported");
    assert.ok(first?.kind === "imported" && (await files.remove(first.entry.id)));
    const again = await all(files.importOriginals({ prefix: "" }));
    assert.deepEqual(
      again.map((f) => f.kind),
      ["imported"],
    );
    assert.equal((await all(files.byName("a"))).length, 1);
    const third = await all(files.importOriginals({ prefix: "" }));
    assert.deepEqual(
      third.map((f) => f.kind),
      ["skipped"],
    );
  });

  it("imports again an original that was replaced", async () => {
    const fake = new Fake();
    fake.add("a", "alpha");
    const { files } = await open(fake);
    await all(files.importOriginals({ prefix: "" }));
    fake.add("a", "alpha two", { etag: "e2" });
    const found = await all(files.importOriginals({ prefix: "" }));
    assert.deepEqual(
      found.map((f) => f.kind),
      ["imported"],
    );
  });

  it("fails unsupported without originals", async () => {
    const { files } = await open(new Fake(), false);
    await assert.rejects(
      all(files.importOriginals({ prefix: "" })),
      (e: { kind?: string }) => e.kind === "unsupported",
    );
  });

  it("fails unsupported over a rules store, and imports on the store inside", async () => {
    const fake = new Fake();
    fake.add("a.txt", "alpha");
    const { store } = await open(fake);
    await assert.rejects(
      all(openFiles(withRules(store, { maxSize: 1024 })).importOriginals({ prefix: "" })),
      (e: { kind?: string }) => e.kind === "unsupported",
    );
    const found = await all(openFiles(store).importOriginals({ prefix: "" }));
    assert.deepEqual(
      found.map((f) => f.kind),
      ["imported"],
    );
  });
});
