import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { openBlobStore, STORE_OPERATIONS, StoreRegistry } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

async function collect(blobs: AsyncIterable<unknown> | unknown[]): Promise<unknown[]> {
  const all: unknown[] = [];
  for await (const item of blobs) all.push(item);
  return all;
}

describe("memory adapter", () => {
  it("passes the store suite", async () => {
    const report = await runStoreSuite({ adapter: memoryAdapter, uri: "memory:" });
    const lines = report.checks.map(
      (c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`,
    );
    assert.equal(report.passed, true, lines.join("\n"));
  });

  it("opens empty as a built-in", async () => {
    const store = await openBlobStore("memory:");
    assert.deepEqual(await collect(store.list?.() ?? []), []);
  });

  it("shares nothing between two stores opened from one URI", async () => {
    const registry = new StoreRegistry();
    const [a, b] = [await registry.open("memory://x"), await registry.open("memory://x")];
    const hash = await a.put(enc("one"));
    assert.equal(await a.has(hash), true);
    assert.equal(await b.has(hash), false);
    assert.deepEqual(await collect(b.list?.() ?? []), []);
  });

  it("is unaffected by changing the buffer put or the buffer got", async () => {
    const store = await openBlobStore("memory:");
    const bytes = enc("keep me");
    const hash = await store.put(bytes);
    bytes.fill(0);
    const first = await store.get(hash);
    assert.deepEqual(first, enc("keep me"));
    first.fill(1);
    assert.deepEqual(await store.get(hash), enc("keep me"));
    const range = await store.getRangeUnverified?.(hash, { offset: 0 });
    const read = new Uint8Array(await new Response(range).arrayBuffer());
    assert.deepEqual(read, enc("keep me"));
  });

  it("offers what a file store offers", async () => {
    const dir = await tempDir("blob-memory-");
    dirs.push(dir);
    const file = await new StoreRegistry({ builtIns: false })
      .registerAdapter(fileAdapter)
      .open(pathToFileURL(dir).href);
    const memory = await openBlobStore("memory:");
    const [fromFile, fromMemory] = [await file.describe(), await memory.describe()];
    for (const op of STORE_OPERATIONS) {
      assert.equal(fromMemory.operations[op]?.state, fromFile.operations[op]?.state, op);
    }
    // A store is an object literal that holds only the methods its adapter backs.
    // Memory also resumes uploads, which a file store does not.
    assert.deepEqual(
      Object.keys(memory)
        .filter((key) => key !== "abandonUpload")
        .sort(),
      Object.keys(file).sort(),
    );
  });

  it("renews a blob put again, so removeIf with the older identity keeps it", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put(enc("again"));
    const [before] = (await collect(store.listEntries?.() ?? [])) as { identity: object }[];
    await store.put(enc("again"));
    const result = await store.removeIf?.(hash, {
      unchangedSince: before?.identity as { modifiedAt: number },
    });
    assert.deepEqual(result, { status: "kept", reason: "changed" });
    assert.equal(await store.has(hash), true);
  });

  it("takes every put source and reads each back through blob(hash)", async () => {
    const store = await openBlobStore("memory:");
    const text = "one source";
    const bytes = enc(text);
    const stream = () => new Blob([bytes]).stream();
    const sources = [
      text,
      bytes,
      bytes.buffer.slice(0) as ArrayBuffer,
      new Blob([bytes]),
      new File([bytes], "a.txt"),
      stream(),
    ];
    const hashes = new Set<string>();
    for (const source of sources) {
      const hash = await store.put(source);
      hashes.add(hash);
      assert.equal(await store.blob(hash).text(), text);
      assert.deepEqual(await store.blob(hash).bytes(), bytes);
    }
    assert.equal(hashes.size, 1);
    const hash = await store.put(JSON.stringify({ n: 1 }));
    assert.deepEqual(await store.blob(hash).json(), { n: 1 });
    assert.equal(await store.blob(hash).exists(), true);
    assert.equal(typeof store.blob(hash).remove, "function");
  });

  it("gives a readonly view with no put or remove that says so", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("kept");
    const view = store.readonly();
    for (const method of [
      "put",
      "putStream",
      "putFile",
      "remove",
      "removeIf",
      "share",
      "uploadLink",
    ])
      assert.equal(method in view, false, method);
    assert.equal(await view.blob(hash).text(), "kept");
    const described = await view.describe();
    assert.equal(described.readonly, true);
    for (const op of ["put", "remove", "share", "upload"] as const)
      assert.equal(described.operations[op]?.state, "unsupported", op);
  });
});
