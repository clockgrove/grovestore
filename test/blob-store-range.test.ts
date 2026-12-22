import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  type BlobStore,
  type ByteRange,
  type RangeRead,
  type StoreBackend,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const enc = new TextEncoder();
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const stream = (bytes: Uint8Array, failAfter?: number, error: unknown = new Error("cut")) => {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const body = failAfter === undefined ? bytes : bytes.subarray(0, failAfter);
      if (!sent && body.length > 0) {
        sent = true;
        controller.enqueue(body);
        return;
      }
      if (failAfter === undefined) controller.close();
      else controller.error(error);
    },
  });
};

async function read(s: ReadableStream<Uint8Array>): Promise<string> {
  const parts: string[] = [];
  const decoder = new TextDecoder();
  for await (const chunk of s) parts.push(decoder.decode(chunk, { stream: true }));
  return parts.join("");
}

interface Options {
  blobs?: Map<string, Uint8Array>;
  withRange?: boolean;
  ignoreRange?: boolean;
  bodyFailsAfter?: number;
  bodyError?: unknown;
  rangeFailsAfter?: number;
  rangeBytes?: (bytes: Uint8Array) => Uint8Array;
}

async function open(options: Options = {}) {
  const blobs = options.blobs ?? new Map<string, Uint8Array>();
  const asked: ByteRange[] = [];
  const backend: StoreBackend = {
    describe: async () => ({ identity: "memory", auth: "none" }),
    get: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "absent");
      return bytes;
    },
    has: async (hash) => blobs.has(hash),
    getStream: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "absent");
      return stream(bytes, options.bodyFailsAfter, options.bodyError);
    },
  };
  if (options.withRange !== false) {
    backend.getRange = async (hash, range): Promise<RangeRead> => {
      asked.push({ ...range });
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "absent");
      if (options.ignoreRange) return { stream: stream(bytes), start: 0 };
      if (range.offset >= bytes.length)
        return { stream: stream(new Uint8Array()), start: range.offset };
      const end = range.length === undefined ? bytes.length : range.offset + range.length;
      const body = (options.rangeBytes ?? ((b) => b))(bytes.subarray(range.offset, end));
      return { stream: stream(body, options.rangeFailsAfter), start: range.offset };
    };
  }
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter({
    scheme: "mem",
    open: () => backend,
  });
  const store: BlobStore = await registry.open("mem://x");
  return { store, blobs, asked };
}

const put = (blobs: Map<string, Uint8Array>, value: string) => {
  const bytes = enc.encode(value);
  const hash = sha(bytes);
  blobs.set(hash, bytes);
  return hash;
};

const kindOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof StoreError);
    return error.kind;
  }
  return "none";
};

test("a range returns only its bytes, to the end when no length is given", async () => {
  const { store, blobs } = await open();
  const hash = put(blobs, "0123456789");
  const range = store.getRangeUnverified;
  assert.ok(range);
  assert.equal(await read(await range.call(store, hash, { offset: 2, length: 3 })), "234");
  assert.equal(await read(await range.call(store, hash, { offset: 7 })), "789");
  assert.equal(await read(await range.call(store, hash, { offset: 8, length: 50 })), "89");
});

test("an offset at or past the end, and any range of an empty blob, is empty", async () => {
  const { store, blobs } = await open();
  const hash = put(blobs, "0123456789");
  const empty = put(blobs, "");
  const range = store.getRangeUnverified;
  assert.ok(range);
  assert.equal(await read(await range.call(store, hash, { offset: 10 })), "");
  assert.equal(await read(await range.call(store, hash, { offset: 1000, length: 4 })), "");
  assert.equal(await read(await range.call(store, empty, { offset: 0 })), "");
  assert.equal(await read(await range.call(store, empty, { offset: 3, length: 2 })), "");
});

test("an absent blob fails not_found before a stream is returned", async () => {
  const { store } = await open();
  assert.equal(
    await kindOf(() => store.getRangeUnverified!(sha(enc.encode("none")), { offset: 0 })),
    "not_found",
  );
});

test("a range that is not a non-negative integer offset and positive length is invalid_input", async () => {
  const { store, blobs } = await open();
  const hash = put(blobs, "0123456789");
  const bad: unknown[] = [
    { offset: -1 },
    { offset: 1.5 },
    { offset: 0, length: 0 },
    { offset: 0, length: 1.5 },
    { offset: 0, length: -2 },
    { offset: "1" },
    {},
    undefined,
    null,
  ];
  for (const range of bad) {
    assert.equal(
      await kindOf(() => store.getRangeUnverified!(hash, range as ByteRange)),
      "invalid_input",
      JSON.stringify(range),
    );
  }
});

test("a server that ignores the range gives the same bytes", async () => {
  const { store, blobs } = await open({ ignoreRange: true });
  const hash = put(blobs, "0123456789");
  assert.equal(await read(await store.getRangeUnverified!(hash, { offset: 2, length: 3 })), "234");
  assert.equal(await read(await store.getRangeUnverified!(hash, { offset: 7 })), "789");
});

test("a range read is not checked against the hash", async () => {
  const { store, blobs } = await open();
  const hash = sha(enc.encode("the right bytes"));
  blobs.set(hash, enc.encode("some other bytes"));
  assert.equal(
    await read(await store.getRangeUnverified!(hash, { offset: 5, length: 5 })),
    "other",
  );
});

test("a backend without getRange leaves getRangeUnverified undefined", async () => {
  const { store } = await open({ withRange: false });
  assert.equal(store.getRangeUnverified, undefined);
});

test("getFile resumes a body cut part-way and still verifies the whole blob", async () => {
  const dir = await tempDir("range-resume");
  try {
    const { store, blobs, asked } = await open({ bodyFailsAfter: 4 });
    const hash = put(blobs, "0123456789");
    const path = join(dir, "out");
    await store.getFile(hash, path);
    assert.deepEqual(asked, [{ offset: 4 }]);
    assert.equal(text(await readFile(path)), "0123456789");
    assert.deepEqual(await readdir(dir), ["out"]);
  } finally {
    await cleanup(dir);
  }
});

test("getFile resumes again when a resume is cut after bringing bytes", async () => {
  const dir = await tempDir("range-resume-again");
  try {
    const { store, blobs, asked } = await open({ bodyFailsAfter: 2, rangeFailsAfter: 3 });
    const hash = put(blobs, "0123456789");
    // Each resume adds 3 bytes before failing; the count of idle resumes resets each time.
    await store.getFile(hash, join(dir, "out"));
    assert.deepEqual(asked.map((r) => r.offset).slice(0, 3), [2, 5, 8]);
    assert.equal(text(await readFile(join(dir, "out"))), "0123456789");
  } finally {
    await cleanup(dir);
  }
});

test("getFile with wrong resumed bytes fails hash_mismatch and leaves nothing", async () => {
  const dir = await tempDir("range-resume-wrong");
  try {
    const { store, blobs } = await open({
      bodyFailsAfter: 4,
      rangeBytes: (b) => b.map((x) => x ^ 1),
    });
    const hash = put(blobs, "0123456789");
    assert.equal(await kindOf(() => store.getFile(hash, join(dir, "out"))), "hash_mismatch");
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await cleanup(dir);
  }
});

test("getFile gives up after 3 resumes that bring no byte", async () => {
  const dir = await tempDir("range-giveup");
  try {
    const { store, blobs, asked } = await open({ bodyFailsAfter: 0, rangeFailsAfter: 0 });
    const hash = put(blobs, "0123456789");
    assert.equal(await kindOf(() => store.getFile(hash, join(dir, "out"))), "unavailable");
    assert.equal(asked.length, 3);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await cleanup(dir);
  }
});

test("getFile does not resume a failure that is not unavailable", async () => {
  const dir = await tempDir("range-no-resume");
  try {
    const { store, blobs, asked } = await open({
      bodyFailsAfter: 4,
      bodyError: new StoreError("forbidden", "no"),
    });
    const hash = put(blobs, "0123456789");
    assert.equal(await kindOf(() => store.getFile(hash, join(dir, "out"))), "forbidden");
    assert.equal(asked.length, 0);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await cleanup(dir);
  }
});

test("getFile on a backend without getRange still fails on a broken body", async () => {
  const dir = await tempDir("range-none");
  try {
    const { store, blobs } = await open({ withRange: false, bodyFailsAfter: 4 });
    const hash = put(blobs, "0123456789");
    assert.equal(await kindOf(() => store.getFile(hash, join(dir, "out"))), "unavailable");
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await cleanup(dir);
  }
});
