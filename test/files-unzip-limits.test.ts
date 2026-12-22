import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { writeZip } from "../src/blob-store-zip.ts";
import { openBlobStore } from "../src/blob-store.ts";
import { openFiles } from "../src/core.ts";

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}

const entry = (path: string, bytes: Uint8Array) => ({
  path,
  size: bytes.length,
  open: async () =>
    new Blob([bytes as Uint8Array<ArrayBuffer>]).stream() as ReadableStream<Uint8Array>,
});

const archive = (items: Array<[string, Uint8Array]>) =>
  collect(writeZip(items.map(([path, bytes]) => entry(path, bytes))));

async function stored(files: ReturnType<typeof openFiles>) {
  const found = [];
  for await (const e of files.find({ prefix: "" })) found.push(e);
  return found;
}

const reasonIs =
  (kind: string, reason: string) => (e: { kind?: string; details?: { reason?: string } }) =>
    e.kind === kind && e.details?.reason === reason;

const open = async () => openFiles(await openBlobStore("memory:"));
const one = new TextEncoder().encode("one");

describe("unzip limits", () => {
  for (const bad of ["../evil", "a/../../evil", "/abs", "C:/x", "a\\..\\b"]) {
    it(`refuses ${JSON.stringify(bad)} and stores nothing`, async () => {
      const files = await open();
      const bytes = await archive([
        ["fine.txt", one],
        [bad, one],
      ]);
      await assert.rejects(files.unzip(bytes), reasonIs("invalid_input", "climbs"));
      assert.deepEqual(await stored(files), []);
    });
  }

  it("stops at too many entries", async () => {
    const files = await open();
    const bytes = await archive([
      ["a", one],
      ["b", one],
      ["c", one],
    ]);
    await assert.rejects(
      files.unzip(bytes, { maxEntries: 2 }),
      reasonIs("invalid_input", "too_many_entries"),
    );
    assert.deepEqual(await stored(files), []);
  });

  it("stops at a declared size over maxBytes", async () => {
    const files = await open();
    const bytes = await archive([
      ["a", new Uint8Array(100)],
      ["b", new Uint8Array(100)],
    ]);
    await assert.rejects(
      files.unzip(bytes, { maxBytes: 150 }),
      reasonIs("invalid_input", "too_large"),
    );
    assert.deepEqual(await stored(files), []);
  });

  it("does not store an entry whose real size beats a lying directory", async () => {
    const files = await open();
    const real = new Uint8Array(200_000);
    const bytes = await archive([
      ["small", one],
      ["big", real],
    ]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let patched = 0;
    for (let i = 0; i + 46 < bytes.length; i++) {
      if (view.getUint32(i, true) === 0x02014b50 && view.getUint32(i + 24, true) === real.length) {
        view.setUint32(i + 24, 10, true);
        patched++;
      }
    }
    assert.equal(patched, 1);
    await assert.rejects(
      files.unzip(bytes, { maxBytes: 1000 }),
      (e: { kind?: string }) => e.kind === "invalid_input",
    );
    assert.deepEqual(
      (await stored(files)).map((e) => e.name),
      ["small"],
    );
  });

  it("stores under a prefix", async () => {
    const files = await open();
    const bytes = await archive([["a/b.txt", one]]);
    const entries = await files.unzip(bytes, { prefix: "in/", compress: false });
    assert.deepEqual(
      entries.map((e) => e.name),
      ["in/a/b.txt"],
    );
    await assert.rejects(
      files.unzip(bytes, { maxBytes: 0 }),
      (e: { kind?: string }) => e.kind === "invalid_input",
    );
  });
});
