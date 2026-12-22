import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32 as zlibCrc32 } from "node:zlib";
import { StoreError } from "../src/blob-store-core.ts";
import {
  crc32,
  DEFAULT_ZIP_LIMITS,
  openZipEntry,
  readZipDirectory,
  type ZipDirectoryEntry,
  type ZipSourceEntry,
  writeZip,
} from "../src/blob-store-zip.ts";

const bytesStream =
  (bytes: Uint8Array, opened?: string[], path = ""): ZipSourceEntry["open"] =>
  async () => {
    opened?.push(path);
    return new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
  };

const source = (path: string, bytes: Uint8Array, opened?: string[]): ZipSourceEntry => ({
  path,
  size: bytes.length,
  modifiedAt: new Date(Date.UTC(2024, 4, 6, 7, 8, 10)),
  open: bytesStream(bytes, opened, path),
});

const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

const toBlob = async (entries: ZipSourceEntry[]) => new Blob([await collect(writeZip(entries))]);

const refusal = async (promise: Promise<unknown>, kind: string, reason?: string) => {
  const error = await promise.then(
    () => undefined,
    (e) => e,
  );
  assert.ok(error instanceof StoreError, `expected StoreError, got ${String(error)}`);
  assert.equal(error.kind, kind);
  if (reason) assert.equal(error.details.reason, reason);
};

const fileOf = (name: string, bytes: Uint8Array) => ({ name, bytes });

test("zip: entries round trip and the archive has the standard structure", async () => {
  const binary = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff);
  const files = [
    fileOf("hello.txt", new TextEncoder().encode("hello hello hello hello")),
    fileOf("empty.bin", new Uint8Array(0)),
    fileOf("dir/binary.bin", binary),
    fileOf("dir/ünï-日本.txt", new TextEncoder().encode("unicode")),
  ];
  const blob = await toBlob(files.map((f) => source(f.name, f.bytes)));
  const head = new DataView(await blob.slice(0, 30).arrayBuffer());
  assert.equal(head.getUint32(0, true), 0x04034b50);
  assert.equal(head.getUint16(6, true) & 0x0808, 0x0808);
  const entries = await readZipDirectory(blob, DEFAULT_ZIP_LIMITS);
  assert.deepEqual(
    entries.map((e) => e.path),
    files.map((f) => f.name),
  );
  assert.equal(entries[0]?.modifiedAt.toISOString(), "2024-05-06T07:08:10.000Z");
  const budget = { remaining: 1_000_000 };
  for (const [i, entry] of entries.entries()) {
    const expected = files[i]?.bytes as Uint8Array;
    assert.equal(entry.size, expected.length);
    assert.equal(entry.crc32, zlibCrc32(expected));
    assert.deepEqual(await collect(openZipEntry(blob, entry, budget)), expected);
  }
  assert.equal(budget.remaining, 1_000_000 - files.reduce((n, f) => n + f.bytes.length, 0));
  assert.equal(crc32(binary), zlibCrc32(binary));
  assert.equal(crc32(binary.subarray(100), crc32(binary.subarray(0, 100))), zlibCrc32(binary));
});

test("zip: python reads the archive when it is installed", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  if (spawnSync("python3", ["--version"]).error) return t.skip("no python3");
  const blob = await toBlob([
    source("a.txt", new TextEncoder().encode("a".repeat(1000))),
    source("é/b", new Uint8Array(0)),
  ]);
  const file = join(mkdtempSync(join(tmpdir(), "zip-")), "x.zip");
  writeFileSync(file, new Uint8Array(await blob.arrayBuffer()));
  const run = spawnSync("python3", ["-I", "-m", "zipfile", "-t", file]);
  assert.equal(run.status, 0, String(run.stderr));
});

test("zip: paths that climb out are refused before any entry opens", async () => {
  for (const path of [
    "../x",
    "a/../../b",
    "/etc/x",
    "C:/x",
    "a\\..\\b",
    "a//b",
    "./a",
    "",
    "a/./b",
    "a\0b",
  ]) {
    const opened: string[] = [];
    const blob = await toBlob([source(path, new TextEncoder().encode("x"), opened)]);
    const error = await readZipDirectory(blob, DEFAULT_ZIP_LIMITS).then(
      () => undefined,
      (e) => e,
    );
    assert.ok(error instanceof StoreError, path);
    assert.equal(error.details.reason, "climbs", path);
    assert.equal(error.details.path, path);
  }
});

test("zip: directory entries are checked and left out", async () => {
  const blob = await toBlob([source("d/", new Uint8Array(0)), source("d/f", new Uint8Array([1]))]);
  assert.deepEqual(
    (await readZipDirectory(blob, DEFAULT_ZIP_LIMITS)).map((e) => e.path),
    ["d/f"],
  );
  await refusal(
    readZipDirectory(await toBlob([source("../", new Uint8Array(0))]), DEFAULT_ZIP_LIMITS),
    "invalid_input",
    "climbs",
  );
});

test("zip: limits on entry count and declared size", async () => {
  const blob = await toBlob([source("a", new Uint8Array(10)), source("b", new Uint8Array(10))]);
  await refusal(
    readZipDirectory(blob, { maxEntries: 1, maxBytes: 100 }),
    "invalid_input",
    "too_many_entries",
  );
  await refusal(
    readZipDirectory(blob, { maxEntries: 2, maxBytes: 19 }),
    "invalid_input",
    "too_large",
  );
  assert.equal((await readZipDirectory(blob, { maxEntries: 2, maxBytes: 20 })).length, 2);
});

test("zip: a header that lies about size cannot unpack past the budget", async () => {
  const blob = await toBlob([source("bomb", new Uint8Array(2_000_000))]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  let central = -1;
  for (let i = bytes.length - 22; i >= 0; i--)
    if (view.getUint32(i, true) === 0x02014b50) central = i;
  view.setUint32(central + 24, 10, true);
  const lying = new Blob([bytes]);
  const [entry] = (await readZipDirectory(lying, DEFAULT_ZIP_LIMITS)) as [ZipDirectoryEntry];
  assert.equal(entry.size, 10);
  await refusal(
    collect(openZipEntry(lying, entry, { remaining: 100 })),
    "invalid_input",
    "too_large",
  );
  await refusal(
    collect(openZipEntry(lying, entry, { remaining: 10_000_000 })),
    "invalid_input",
    "corrupt",
  );
});

test("zip: a wrong CRC and damaged data are refused", async () => {
  const blob = await toBlob([source("a", new TextEncoder().encode("some text some text"))]);
  const [entry] = (await readZipDirectory(blob, DEFAULT_ZIP_LIMITS)) as [ZipDirectoryEntry];
  await refusal(
    collect(openZipEntry(blob, { ...entry, crc32: entry.crc32 ^ 1 }, { remaining: 1000 })),
    "invalid_input",
    "crc",
  );
  await refusal(
    collect(openZipEntry(blob, { ...entry, size: entry.size + 1 }, { remaining: 1000 })),
    "invalid_input",
    "corrupt",
  );
  await refusal(
    readZipDirectory(new Blob([new Uint8Array(100)]), DEFAULT_ZIP_LIMITS),
    "invalid_input",
    "corrupt",
  );
});

test("zip: an entry whose bytes differ from its declared size fails the stream", async () => {
  const bytes = new Uint8Array(100);
  await refusal(
    collect(writeZip([{ ...source("a", bytes), size: 99 }])),
    "invalid_input",
    "size_mismatch",
  );
  await refusal(
    collect(writeZip([{ ...source("a", bytes), size: 101 }])),
    "invalid_input",
    "size_mismatch",
  );
});

test("zip: an abort errors the stream and a cancel cancels the open entry", async () => {
  const controller = new AbortController();
  let cancelled = false;
  const slow: ZipSourceEntry = {
    path: "slow",
    size: 10,
    open: async () =>
      new ReadableStream<Uint8Array>({
        pull: () => new Promise(() => {}),
        cancel() {
          cancelled = true;
        },
      }),
  };
  const reader = writeZip([slow], { signal: controller.signal }).getReader();
  await reader.read();
  const pending = reader.read();
  setTimeout(() => controller.abort(new Error("stop")), 10);
  await assert.rejects(pending, /stop/);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(cancelled);

  cancelled = false;
  const second = writeZip([slow]).getReader();
  await second.read();
  void second.read().catch(() => {});
  await new Promise((r) => setTimeout(r, 10));
  await second.cancel();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(cancelled);
});

test("zip: exactly 65535 entries read back", async () => {
  const total = 0xffff;
  function* generate(): Generator<ZipSourceEntry> {
    for (let i = 0; i < total; i++)
      yield { path: `f${i}`, size: 0, open: async () => new Blob([]).stream() };
  }
  const blob = new Blob([await collect(writeZip(generate()))]);
  const entries = await readZipDirectory(blob, { maxEntries: 100_000, maxBytes: 10 });
  assert.equal(entries.length, total);
  assert.equal(entries[total - 1]?.path, `f${total - 1}`);
});

test("zip: more than 65535 entries use the zip64 directory and read back", async () => {
  const total = 70_000;
  let pulled = 0;
  function* generate(): Generator<ZipSourceEntry> {
    for (let i = 0; i < total; i++) {
      pulled++;
      yield { path: `f${i}`, size: 0, open: async () => new Blob([]).stream() };
    }
  }
  const blob = new Blob([await collect(writeZip(generate()))]);
  assert.equal(pulled, total);
  const tail = new DataView(await blob.slice(blob.size - 98).arrayBuffer());
  assert.equal(tail.getUint32(0, true), 0x06064b50);
  assert.equal(tail.getUint32(56, true), 0x07064b50);
  assert.equal(tail.getUint32(76, true), 0x06054b50);
  assert.equal(tail.getUint16(76 + 10, true), 0xffff);
  await refusal(readZipDirectory(blob, DEFAULT_ZIP_LIMITS), "invalid_input", "too_many_entries");
  const entries = await readZipDirectory(blob, { maxEntries: 100_000, maxBytes: 10 });
  assert.equal(entries.length, total);
  assert.equal(entries[total - 1]?.path, `f${total - 1}`);
});

test("zip: memory does not grow with the content", async () => {
  const chunk = new Uint8Array(1 << 20).map((_, i) => (i * 31) & 0xff);
  const chunks = 256;
  const big: ZipSourceEntry = {
    path: "big",
    size: chunk.length * chunks,
    open: async () => {
      let n = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (n++ < chunks) controller.enqueue(chunk.slice());
          else controller.close();
        },
      });
    },
  };
  const before = process.memoryUsage();
  let peak = 0;
  let written = 0;
  const reader = writeZip([big]).getReader();
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    written += part.value.length;
    const now = process.memoryUsage();
    peak = Math.max(peak, now.arrayBuffers - before.arrayBuffers, now.rss - before.rss);
  }
  assert.ok(written > 0);
  assert.ok(peak < 96 * 1024 * 1024, `grew by ${peak}`);
});

test("zip: an entry whose deflate could pass 4 GiB is written as ZIP64", async () => {
  // Just under the old 0xffff0000 cut: random bytes this long deflate past 0xffffffff.
  const size = 0xffff0000 - 1;
  let opened = false;
  const entry: ZipSourceEntry = {
    path: "big.bin",
    size,
    open: async () => {
      opened = true;
      return new Blob([]).stream();
    },
  };
  const reader = writeZip([entry]).getReader();
  const first = await reader.read();
  await reader.cancel();
  assert.ok(first.value);
  const v = new DataView(first.value.buffer, first.value.byteOffset, first.value.byteLength);
  assert.equal(v.getUint32(0, true), 0x04034b50);
  assert.equal(v.getUint16(4, true), 45);
  assert.equal(v.getUint16(28, true), 20);
  assert.equal(opened, false);
});
