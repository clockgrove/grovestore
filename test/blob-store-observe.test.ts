import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { azAdapter } from "../src/blob-store-az.ts";
import { usePlatform } from "../src/blob-store-core.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { gsAdapter } from "../src/blob-store-gs.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { localFiles } from "../src/blob-store-local.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { s3Adapter } from "../src/blob-store-s3.ts";
import {
  type BlobStore,
  openBlobStore,
  type StoreCallEnd,
  type StoreCallEvent,
  StoreRegistry,
} from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { spyOn } from "./helpers/spy-adapter.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

function watch() {
  const events: StoreCallEvent[] = [];
  const ends = () => events.filter((e): e is StoreCallEnd => e.phase === "end");
  return { events, ends, observer: (event: StoreCallEvent) => void events.push(event) };
}

async function opened(uri = "memory:") {
  const seen = watch();
  const store = await openBlobStore(uri, { observer: seen.observer });
  return { store, ...seen };
}

describe("store observer", () => {
  it("reports a start and an end with every field", async () => {
    const { store, events } = await opened();
    const hash = await store.put(enc("hello"));
    await store.get(hash);
    const [start, end] = events.slice(2);
    assert.equal(events.length, 4);
    assert.equal(start?.phase, "start");
    assert.deepEqual(
      { operation: start?.operation, scheme: start?.scheme, hash: start?.hash },
      { operation: "get", scheme: "memory", hash },
    );
    assert.ok(end && end.phase === "end");
    assert.equal(end.id, start?.id);
    assert.equal(end.bytes, 5);
    assert.equal(end.outcome, "ok");
    assert.equal(end.errorKind, undefined);
    assert.ok(end.durationMs >= 0);
    assert.ok(Object.isFrozen(end));
    const put = events[1] as StoreCallEnd;
    assert.deepEqual([put.operation, put.hash, put.bytes], ["put", hash, 5]);
    assert.equal(events[0]?.hash, undefined);
  });

  it("reports the error kind of a failed call", async () => {
    const { store, ends } = await opened();
    await assert.rejects(store.get("0".repeat(64)));
    const end = ends()[0];
    assert.equal(end?.outcome, "failed");
    assert.equal(end?.errorKind, "not_found");
    assert.equal(end?.bytes, 0);
  });

  it("works through a registry and counts source sizes", async () => {
    const seen = watch();
    const store = await new StoreRegistry({ observer: seen.observer }).open("memory:");
    await store.put("héllo");
    await store.put(new Blob(["abc"]));
    await store.put(new Uint8Array(4));
    await store.put(new Response("streamed!").body as ReadableStream<Uint8Array>);
    assert.deepEqual(
      seen.ends().map((e) => e.bytes),
      [6, 3, 4, 9],
    );
    assert.throws(
      () => new StoreRegistry({ observer: 1 as never }),
      (e) => (e as { kind?: string }).kind === "invalid_input",
    );
  });

  it("reports putStream, has, stat, remove and putFile and getFile", async () => {
    const dir = await tempDir("observe");
    dirs.push(dir);
    const { store, ends } = await opened(pathToFileURL(`${dir}/store`).href);
    const bytes = enc("file bytes");
    const source = join(dir, "in.txt");
    await writeFile(source, bytes);
    const hash = await store.putFile(source);
    await store.getFile(hash, join(dir, "out.txt"));
    await store.has(hash);
    await store.stat(hash);
    await store.remove?.(hash);
    const got = ends().map((e) => [e.operation, e.bytes, e.outcome]);
    assert.deepEqual(got, [
      ["putFile", 10, "ok"],
      ["getFile", 10, "ok"],
      ["has", 0, "ok"],
      ["stat", 0, "ok"],
      ["remove", 0, "ok"],
    ]);
    assert.equal(ends()[0]?.hash, sha256Hex(bytes));
    await store.putStream(hash, new Response(bytes).body as ReadableStream<Uint8Array>, {
      size: 10,
    });
    assert.deepEqual(ends().at(-1)?.bytes, 10);
  });

  it("reports a handle call as one event", async () => {
    const { store, events } = await opened();
    const hash = await store.put(enc("abc"));
    events.length = 0;
    assert.equal(await store.blob(hash).text(), "abc");
    assert.deepEqual(
      events.map((e) => [e.phase, e.operation]),
      [
        ["start", "get"],
        ["end", "get"],
      ],
    );
    events.length = 0;
    await store.readonly().get(hash);
    assert.equal(events.length, 2);
  });

  it("is not changed by an observer that throws or never settles", async () => {
    const hash = sha256Hex(enc("abc"));
    for (const observer of [
      () => {
        throw new Error("boom");
      },
      () => new Promise<void>(() => {}),
      () => Promise.reject(new Error("late")),
    ] as never[]) {
      const store: BlobStore = await openBlobStore("memory:", { observer });
      assert.equal(await store.put(enc("abc")), hash);
      assert.deepEqual(await store.get(hash), enc("abc"));
      await assert.rejects(
        store.get("1".repeat(64)),
        (e) => (e as { kind?: string }).kind === "not_found",
      );
      assert.equal(await new Response(await store.getStream(hash)).text(), "abc");
    }
  });

  it("builds no event and times nothing without an observer", async () => {
    const store = await openBlobStore("memory:");
    const real = performance.now;
    let calls = 0;
    performance.now = () => {
      calls++;
      return real.call(performance);
    };
    try {
      const hash = await store.put(enc("abc"));
      await store.get(hash);
      await new Response(await store.getStream(hash)).arrayBuffer();
    } finally {
      performance.now = real;
    }
    assert.equal(calls, 0);
  });

  it("ends a streamed read when the stream ends, not when it is returned", async () => {
    const { store, events, ends } = await opened();
    const hash = await store.put(enc("streamed"));
    events.length = 0;
    const stream = await store.getStream(hash);
    assert.equal(ends().length, 0);
    const reader = stream.getReader();
    await reader.read();
    assert.equal(ends().length, 0);
    while (!(await reader.read()).done);
    assert.equal(ends().length, 1);
    assert.deepEqual(
      [ends()[0]?.operation, ends()[0]?.bytes, ends()[0]?.outcome],
      ["getStream", 8, "ok"],
    );
  });

  it("ends a streamed read as failed when the stream errors at its end", async () => {
    const { adapter, spy } = spyOn(memoryAdapter);
    const seen = watch();
    const registry = new StoreRegistry({
      builtIns: false,
      observer: seen.observer,
    }).registerAdapter(adapter);
    const store = await registry.open("memory:");
    const hash = await store.put(enc("good bytes"));
    spy.tamper = true;
    await assert.rejects(new Response(await store.getStream(hash)).arrayBuffer());
    const end = seen.ends().at(-1);
    assert.equal(end?.outcome, "failed");
    assert.equal(end?.errorKind, "hash_mismatch");
  });

  it("ends a streamed read as cancelled when the reader cancels, once", async () => {
    const { store, ends } = await opened();
    const hash = await store.put(enc("cancel me"));
    const stream = await store.getStream(hash);
    await stream.cancel("enough");
    await stream.cancel("again");
    assert.equal(ends().at(-1)?.operation, "getStream");
    assert.equal(ends().at(-1)?.outcome, "cancelled");
    assert.equal(ends().filter((e) => e.operation === "getStream").length, 1);
  });

  it("reports an aborted call as cancelled", async () => {
    const { store, ends } = await opened();
    const hash = await store.put(enc("abc"));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(store.get(hash, { signal: controller.signal }));
    assert.equal(ends().at(-1)?.outcome, "cancelled");
  });

  it("ends a listing on completion and on an early break", async () => {
    const { store, events, ends } = await opened();
    await store.put(enc("a"));
    await store.put(enc("b"));
    events.length = 0;
    const entries = store.list?.();
    assert.equal(events.length, 1);
    for await (const _ of entries ?? []);
    assert.deepEqual([ends().length, ends()[0]?.outcome], [1, "ok"]);
    for await (const _ of store.list?.() ?? []) break;
    assert.deepEqual(
      [ends().length, ends()[1]?.operation, ends()[1]?.outcome],
      [2, "list", "cancelled"],
    );
  });

  it("keeps list an iterator that can be stepped directly, ending once", async () => {
    const { store, ends } = await opened();
    await store.put(enc("a"));
    const iterator = store.list?.();
    assert.ok(iterator);
    assert.equal(iterator[Symbol.asyncIterator](), iterator);
    const first = await (iterator as AsyncIterableIterator<string>).next();
    assert.equal(first.done, false);
    const listEnds = () => ends().filter((e) => e.operation === "list");
    assert.equal(listEnds().length, 0);
    await (iterator as AsyncIterableIterator<string>).next();
    await (iterator as AsyncIterableIterator<string>).next();
    assert.deepEqual(
      listEnds().map((e) => e.outcome),
      ["ok"],
    );
  });

  it("reports the bytes counted when a put stream fails", async () => {
    const { store, ends } = await opened();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc("abcd"));
      },
      pull() {
        throw new Error("broken");
      },
    });
    await assert.rejects(store.put(source));
    assert.deepEqual([ends()[0]?.outcome, ends()[0]?.bytes], ["failed", 4]);
  });
});

describe("store observer, review fixes", () => {
  it("leaves a stream source unlocked when put refuses it before reading", async () => {
    const { store, ends } = await opened();
    const stream = new Response("never read").body as ReadableStream<Uint8Array>;
    await assert.rejects(
      store.put(stream, { maxSize: -1 }),
      (e) => (e as { kind?: string }).kind === "invalid_input",
    );
    assert.equal(stream.locked, false);
    assert.equal(ends()[0]?.errorKind, "invalid_input");
  });

  it("takes putFile and getFile bytes from the call, never from a second stat", async () => {
    const dir = await tempDir("observe-meter");
    dirs.push(dir);
    const source = join(dir, "in.txt");
    const target = join(dir, "out.txt");
    await writeFile(source, enc("file bytes"));
    let sized = 0;
    usePlatform({
      adapters: () => [fileAdapter, memoryAdapter],
      files: {
        ...localFiles,
        async size(path) {
          // The store's own stat answers; any later one fails, as a moved file would.
          if (path !== source || ++sized > 1) throw new Error("gone");
          return localFiles.size(path);
        },
      },
    });
    try {
      const { store, ends } = await opened(pathToFileURL(`${dir}/store`).href);
      const hash = await store.putFile(source);
      await store.getFile(hash, target);
      assert.deepEqual(
        ends().map((e) => [e.operation, e.bytes, e.outcome]),
        [
          ["putFile", 10, "ok"],
          ["getFile", 10, "ok"],
        ],
      );
    } finally {
      usePlatform({
        adapters: () => [azAdapter, fileAdapter, gsAdapter, httpsAdapter, memoryAdapter, s3Adapter],
        files: localFiles,
      });
    }
  });
});
