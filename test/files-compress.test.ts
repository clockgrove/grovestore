import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { recordsOf } from "../src/blob-store-core.ts";
import { openBlobStore } from "../src/blob-store.ts";
import { type FileEntry, openFiles } from "../src/core.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = "grove store compresses repeated text. ".repeat(2000);
const textBytes = new TextEncoder().encode(text);

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}

const kind = (expected: string) => (error: { kind?: string }) => error.kind === expected;

async function open() {
  const store = await openBlobStore("memory:");
  return { store, files: openFiles(store) };
}

describe("files compress", () => {
  it("stores compressible text as gzip and reads the original back", async () => {
    const { store, files } = await open();
    const entry = await files.put(text, { compress: true, name: "a.txt" });
    assert.equal(entry.encoding, "gzip");
    assert.equal(entry.originalHash, sha(textBytes));
    assert.equal(entry.originalSize, textBytes.length);
    assert.ok(entry.size < textBytes.length);
    const stored = Buffer.from(await store.get(entry.hash));
    assert.equal(stored.length, entry.size);
    assert.deepEqual([stored[0], stored[1]], [0x1f, 0x8b]);
    assert.equal(sha(stored), entry.hash);
    assert.equal((await collect(await files.read(entry.id))).toString(), text);
    assert.equal((await collect(await files.read(entry))).toString(), text);
  });

  it("stores content that does not shrink as it is", async () => {
    const { store, files } = await open();
    const random = randomBytes(4096);
    const entry = await files.put(random, { compress: true });
    assert.equal(entry.encoding, undefined);
    assert.equal(entry.originalHash, undefined);
    assert.equal(entry.hash, sha(random));
    assert.equal(entry.size, random.length);
    assert.deepEqual(Buffer.from(await store.get(entry.hash)), random);
    assert.deepEqual(await collect(await files.read(entry.id)), random);

    const empty = await files.put(new Uint8Array(0), { compress: true });
    assert.equal(empty.encoding, undefined);
    assert.equal(empty.hash, sha(new Uint8Array(0)));
    assert.equal((await collect(await files.read(empty))).length, 0);
  });

  it("leaves put without compress unchanged", async () => {
    const { files } = await open();
    const entry = await files.put(text);
    assert.equal(entry.encoding, undefined);
    assert.equal(entry.hash, sha(textBytes));
    await assert.rejects(
      files.put(text, { compress: "yes" as unknown as boolean }),
      kind("invalid_input"),
    );
  });

  it("compresses a stream and a Blob", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gzip-"));
    try {
      const { files } = await open();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < textBytes.length; at += 5000)
            controller.enqueue(textBytes.subarray(at, at + 5000));
          controller.close();
        },
      });
      const fromStream = await files.put(stream, { compress: true, tempDir: dir });
      assert.equal(fromStream.encoding, "gzip");
      assert.equal(fromStream.originalHash, sha(textBytes));
      assert.equal((await collect(await files.read(fromStream))).toString(), text);
      assert.deepEqual(await readdir(dir), []);

      const fromBlob = await files.put(new Blob([textBytes]), { compress: true });
      assert.equal(fromBlob.encoding, "gzip");
      assert.equal(fromBlob.hash, fromStream.hash);
      assert.equal((await collect(await files.read(fromBlob.id))).toString(), text);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails hash_mismatch on a tampered blob, a forged entry or a corrupt gzip", async () => {
    const { store, files } = await open();
    const entry = await files.put(text, { compress: true });
    const forged: FileEntry = { ...entry, originalHash: sha(new Uint8Array([1])) };
    await assert.rejects(collect(await files.read(forged)), kind("hash_mismatch"));
    const wrongSize: FileEntry = { ...entry, originalSize: (entry.originalSize ?? 0) + 1 };
    await assert.rejects(collect(await files.read(wrongSize)), kind("hash_mismatch"));

    const junk = new TextEncoder().encode("not gzip at all");
    await store.put(junk);
    const corrupt: FileEntry = { ...entry, hash: sha(junk), size: junk.length };
    await assert.rejects(collect(await files.read(corrupt)), kind("hash_mismatch"));

    const folder = await mkdtemp(join(tmpdir(), "gzip-file-"));
    try {
      const disk = await openBlobStore(pathToFileURL(`${folder}/`).href);
      const diskFiles = openFiles(disk);
      const stored = await diskFiles.put(text, { compress: true });
      const bad = join(folder, "blobs", stored.hash.slice(0, 2), stored.hash);
      const { readFile, writeFile } = await import("node:fs/promises");
      let path = bad;
      try {
        await readFile(path);
      } catch {
        const found = (await readdir(folder, { recursive: true })).find((p) =>
          p.endsWith(stored.hash),
        );
        assert.ok(found);
        path = join(folder, found);
      }
      const bytes = await readFile(path);
      bytes.set([(bytes.at(-12) ?? 0) ^ 0xff], bytes.length - 12);
      await writeFile(path, bytes);
      await assert.rejects(collect(await diskFiles.read(stored.id)), (error: { kind?: string }) =>
        ["hash_mismatch", "not_found"].includes(error.kind ?? ""),
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("returns the new fields from get, latest and byName and honours maxSize", async () => {
    const { store, files } = await open();
    const entry = await files.put(text, { compress: true, name: "n.txt" });
    const fields = (e: FileEntry | undefined) =>
      e && [e.encoding, e.originalHash, e.originalSize, e.hash, e.size];
    const want = fields(entry);
    assert.deepEqual(fields(await files.get(entry.id)), want);
    assert.deepEqual(fields(await files.latest("n.txt")), want);
    for await (const found of files.byName("n.txt")) assert.deepEqual(fields(found), want);
    assert.ok(recordsOf(store));

    await assert.rejects(files.put(text, { compress: true, maxSize: 100 }), kind("invalid_input"));
    await assert.rejects(
      files.put(new Blob([textBytes]), { compress: true, maxSize: 100 }),
      kind("invalid_input"),
    );
  });
});
