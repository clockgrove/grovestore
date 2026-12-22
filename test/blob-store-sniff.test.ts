import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { type InspectedContent, INSPECT, type Inspector } from "../src/blob-store-core.ts";
import {
  DETECTABLE_TYPES,
  detectType,
  HEAD_BYTES,
  normalType,
  typeMatches,
} from "../src/blob-store-sniff.ts";
import { type BlobStore, openBlobStore } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const text = (value: string) => Uint8Array.from(value, (c) => c.charCodeAt(0));
const pad = (...parts: Array<string | number[]>) =>
  Uint8Array.from([
    ...parts.flatMap((p) => (typeof p === "string" ? [...text(p)] : p)),
    ...new Array(16).fill(0),
  ]);
const sfnt = [0, 0x0a, 0, 0x80, 0, 3, 0, 0x20];
const utf16 = (value: string) =>
  Uint8Array.from([0xff, 0xfe, ...[...value].flatMap((c) => [c.charCodeAt(0), 0])]);
const box = (brand: string) => pad([0, 0, 0, 16], "ftyp", brand, [0, 0, 0, 0]);

describe("detectType", () => {
  const cases: Array<[string, Uint8Array]> = [
    ["image/png", pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ["image/jpeg", pad([0xff, 0xd8, 0xff, 0xe0])],
    ["image/gif", pad("GIF89a")],
    ["image/webp", pad("RIFF", [1, 0, 0, 0], "WEBP")],
    ["image/bmp", pad("BM", [0x46, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0, 40, 0, 0, 0])],
    ["image/x-icon", pad([0, 0, 1, 0, 1, 0])],
    ["image/tiff", pad([0x49, 0x49, 0x2a, 0])],
    ["image/tiff", pad([0x4d, 0x4d, 0, 0x2a])],
    ["image/avif", box("avif")],
    ["image/heic", box("heic")],
    ["image/heic", box("mif1")],
    ["video/mp4", box("isom")],
    ["video/mp4", box("mp42")],
    ["audio/mp4", box("M4A ")],
    ["video/quicktime", box("qt  ")],
    ["video/webm", pad([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x82, 0x84], "webm")],
    ["video/x-matroska", pad([0x1a, 0x45, 0xdf, 0xa3, 0x88, 0x42, 0x82, 0x88], "matroska")],
    ["audio/ogg", pad("OggS")],
    ["audio/mpeg", pad("ID3", [4, 0])],
    ["audio/mpeg", pad([0xff, 0xfb, 0x90])],
    ["audio/wav", pad("RIFF", [1, 0, 0, 0], "WAVE")],
    ["audio/flac", pad("fLaC")],
    ["application/pdf", pad("%PDF-1.7")],
    ["application/zip", pad("PK", [3, 4])],
    ["application/zip", pad("PK", [5, 6])],
    ["application/gzip", pad([0x1f, 0x8b, 8])],
    ["application/x-7z-compressed", pad([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
    ["application/vnd.rar", pad("Rar!", [0x1a, 7])],
    ["application/wasm", pad([0, 0x61, 0x73, 0x6d])],
    ["font/woff", pad("wOFF", [0, 1, 0, 0])],
    ["font/woff2", pad("wOF2", "OTTO")],
    ["font/ttf", pad([0, 1, 0, 0], sfnt)],
    ["font/ttf", pad("true", sfnt)],
    ["font/otf", pad("OTTO", sfnt)],
  ];
  for (const [type, head] of cases) {
    it(`finds ${type}`, () => assert.equal(detectType(head), type));
  }
  it("names every type it can detect", () => {
    for (const [type] of cases) assert.ok(DETECTABLE_TYPES.has(type));
  });
  it("finds nothing in plain bytes, an empty head or an invalid frame", () => {
    assert.equal(detectType(text("hello world")), undefined);
    assert.equal(detectType(new Uint8Array()), undefined);
    assert.equal(detectType(pad([0xff, 0xe1])), undefined);
  });
  it("finds nothing in text that starts like a short signature", () => {
    for (const value of [
      "true",
      "true or false, said the plain text file",
      "BMW owners manual, chapter one",
      "ID3 tags are described elsewhere",
      "OTTO went to the shops",
      "OggS and ends",
      "fLaC is a codec",
      "wOFF the record",
    ])
      assert.equal(detectType(text(value)), undefined, value);
    assert.equal(detectType(utf16("hello, world")), undefined);
    assert.equal(detectType(utf16("a")), undefined);
  });
});

describe("normalType and typeMatches", () => {
  it("normalizes", () => {
    assert.equal(normalType(" Image/PNG ; charset=x"), "image/png");
  });
  it("matches equal types, aliases and families", () => {
    assert.equal(typeMatches("IMAGE/PNG; a=b", "image/png"), "match");
    assert.equal(typeMatches("audio/x-wav", "audio/wav"), "match");
    assert.equal(typeMatches("image/pjpeg", "image/jpeg"), "match");
    assert.equal(typeMatches("application/x-zip-compressed", "application/zip"), "match");
    assert.equal(
      typeMatches(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/zip",
      ),
      "match",
    );
    assert.equal(typeMatches("application/epub+zip", "application/zip"), "match");
    assert.equal(typeMatches("audio/mp4", "video/mp4"), "match");
    assert.equal(typeMatches("video/mp4", "video/quicktime"), "match");
    assert.equal(typeMatches("video/webm", "video/x-matroska"), "match");
  });
  it("mismatches other detected types", () => {
    assert.equal(typeMatches("image/png", "image/jpeg"), "mismatch");
    assert.equal(typeMatches("text/plain", "image/png"), "mismatch");
    assert.equal(typeMatches("application/zip", "application/pdf"), "mismatch");
  });
  it("judges a missing sign by whether the type is detectable", () => {
    assert.equal(typeMatches("image/png", undefined), "mismatch");
    assert.equal(typeMatches("image/jpg", undefined), "mismatch");
    assert.equal(typeMatches("text/plain", undefined), "unknown");
  });
});

async function drain(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return Uint8Array.from(parts.flatMap((p) => [...p]));
}

interface Seen {
  hash: string;
  size: number;
  head: Uint8Array;
  body: Uint8Array;
  again: Uint8Array;
}

function recorder(extra: Partial<Inspector> = {}) {
  const seen: Seen[] = [];
  const inspector: Inspector = {
    ...extra,
    async inspect(content: InspectedContent) {
      seen.push({
        hash: content.hash,
        size: content.size,
        head: content.head,
        body: await drain(content.open()),
        again: await drain(content.open()),
      });
    },
  };
  return { seen, options: { [INSPECT]: inspector } as never };
}

const big = Uint8Array.from({ length: HEAD_BYTES + 500 }, (_, i) => i % 251);
const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 3000));
      controller.enqueue(bytes.subarray(3000));
      controller.close();
    },
  });

async function stores(): Promise<Array<[string, BlobStore]>> {
  const dir = await tempDir("sniff-");
  dirs.push(dir);
  const seen: unknown[] = [];
  return [
    ["memory", await openBlobStore("memory:")],
    ["file", await openBlobStore(pathToFileURL(dir).href)],
    ["observed", await openBlobStore("memory:", { observer: (event) => void seen.push(event) })],
  ];
}

describe("inspection hook", () => {
  it("tells the inspector the hash, size, head and bytes of every source", async () => {
    for (const [name, store] of await stores()) {
      const dir = await tempDir("sniff-file-");
      dirs.push(dir);
      const path = join(dir, "data.bin");
      await writeFile(path, big);
      const sources: Array<[string, () => Parameters<BlobStore["put"]>[0], Uint8Array]> = [
        ["bytes", () => big, big],
        ["string", () => "héllo", new TextEncoder().encode("héllo")],
        ["blob", () => new Blob([big]), big],
      ];
      if (name !== "memory" && name !== "observed")
        sources.push(["stream", () => streamOf(big), big]);
      for (const [kind, make, expected] of sources) {
        const { seen, options } = recorder();
        const hash = await store.put(make(), options);
        assert.equal(hash, sha256Hex(expected), `${name} ${kind}`);
        assert.equal(seen.length, 1);
        const one = seen[0] as Seen;
        assert.equal(one.hash, hash);
        assert.equal(one.size, expected.length);
        assert.deepEqual(one.head, expected.subarray(0, HEAD_BYTES));
        assert.deepEqual(one.body, expected);
        assert.deepEqual(one.again, expected);
        assert.equal(await store.has(hash), true);
      }
      if (store.putFile) {
        const { seen, options } = recorder();
        const hash = await store.putFile(path, options);
        const one = seen[0] as Seen;
        assert.equal(one.hash, hash);
        assert.equal(one.size, big.length);
        assert.deepEqual(one.head, big.subarray(0, HEAD_BYTES));
        assert.deepEqual(one.body, big);
      }
    }
  });

  it("stores nothing when the inspector throws", async () => {
    const dir = await tempDir("sniff-throw-");
    dirs.push(dir);
    const path = join(dir, "data.bin");
    await writeFile(path, big);
    const refusal = new Error("refused");
    const options = {
      [INSPECT]: {
        inspect() {
          throw refusal;
        },
      },
    } as never;
    for (const [name, store] of await stores()) {
      const attempts: Array<() => Promise<string>> = [
        () => store.put(big, options),
        () => store.put(new Blob([big]), options),
        () => store.putFile(path, options),
      ];
      if (name === "file") attempts.push(() => store.put(streamOf(big), options));
      for (const attempt of attempts) {
        await assert.rejects(attempt, (error) => error === refusal);
      }
      assert.equal(await store.has(sha256Hex(big)), false);
    }
  });

  it("refuses content past the inspector's maxSize with its own error", async () => {
    const dir = await tempDir("sniff-cap-");
    dirs.push(dir);
    const path = join(dir, "data.bin");
    await writeFile(path, big);
    const tooLong = new Error("too long");
    const { options } = recorder({ maxSize: 100, tooLong: () => tooLong });
    for (const [name, store] of await stores()) {
      const attempts: Array<() => Promise<string>> = [
        () => store.put(big, options),
        () => store.put(new Blob([big]), options),
        () => store.putFile(path, options),
      ];
      if (name === "file") attempts.push(() => store.put(streamOf(big), options));
      for (const attempt of attempts) {
        await assert.rejects(attempt, (error) => error === tooLong);
      }
      assert.equal(await store.has(sha256Hex(big)), false);
    }
  });

  it("keeps a smaller caller maxSize and its error", async () => {
    const tooLong = new Error("too long");
    const { options } = recorder({ maxSize: 100, tooLong: () => tooLong });
    const store = await openBlobStore("memory:");
    await assert.rejects(
      store.put(big, { ...(options as object), maxSize: 10 } as never),
      (error) => error !== tooLong && (error as { kind?: string }).kind === "invalid_input",
    );
  });
});
