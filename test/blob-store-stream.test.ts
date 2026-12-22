import assert from "node:assert/strict";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { type BlobStore, type StoreAdapter, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

async function fresh(): Promise<string> {
  const dir = await tempDir("blob-stream-");
  dirs.push(dir);
  return dir;
}

async function openFile(root: string): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(root).href);
}

const chunked = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(parts));
    parts.push(value);
  }
}

const mismatch = (e: unknown) => e instanceof StoreError && e.kind === "hash_mismatch";
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

describe("file store streaming", () => {
  it("putStream stores the bytes and returns the hash", async () => {
    const store = await openFile(await fresh());
    const bytes = enc("streamed bytes");
    const hash = sha(bytes);
    assert.equal(
      await store.putStream(hash, chunked(bytes.slice(0, 5), bytes.slice(5)), {
        size: bytes.length,
      }),
      hash,
    );
    assert.deepEqual(await store.get(hash), bytes);
  });

  it("blames the caller's stream or path, not the store", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const bytes = enc("blame");
    const cause = new Error("client went away");
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(cause);
      },
    });
    await assert.rejects(store.putStream(sha(bytes), source, { size: bytes.length }), {
      kind: "invalid_input",
      cause,
    });
    assert.equal(await store.has(sha(bytes)), false);

    const hash = await store.put(bytes);
    for (const path of [join(root, "missing", "copy"), root]) {
      await assert.rejects(
        store.getFile(hash, path),
        (e) => e instanceof StoreError && e.kind === "invalid_input" && e.details.path === path,
      );
    }
  });

  it("putStream of other bytes fails hash_mismatch with nothing under the key or in the folder", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const hash = sha(enc("wanted"));
    await assert.rejects(store.putStream(hash, chunked(enc("other")), { size: 5 }), mismatch);
    assert.equal(await store.has(hash), false);
    assert.deepEqual(await readdir(join(root, "sha256")), []);
  });

  it("putStream with a wrong size fails hash_mismatch with details", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const bytes = enc("sized");
    const hash = sha(bytes);
    await assert.rejects(
      store.putStream(hash, chunked(bytes), { size: 9 }),
      (e: unknown) =>
        mismatch(e) &&
        (e as StoreError).details.size === 9 &&
        (e as StoreError).details.actualSize === 5,
    );
    assert.equal(await store.has(hash), false);
    assert.deepEqual(await readdir(join(root, "sha256")), []);
  });

  it("putStream rejects a bad size and a non-stream as invalid_input", async () => {
    const store = await openFile(await fresh());
    const hash = sha(enc("x"));
    for (const size of [-1, 1.5, Number.NaN]) {
      await assert.rejects(
        store.putStream(hash, chunked(enc("x")), { size }),
        (e: unknown) => e instanceof StoreError && e.kind === "invalid_input",
      );
    }
    await assert.rejects(
      store.putStream(hash, enc("x") as never, { size: 1 }),
      (e: unknown) => e instanceof StoreError && e.kind === "invalid_input",
    );
  });

  it("getStream returns the bytes", async () => {
    const store = await openFile(await fresh());
    const bytes = enc("read back");
    const hash = await store.put(bytes);
    assert.deepEqual(await readAll(await store.getStream(hash)), bytes);
  });

  it("getStream of an absent hash rejects not_found before a stream is handed out", async () => {
    const store = await openFile(await fresh());
    await assert.rejects(
      store.getStream(sha(enc("absent"))),
      (e: unknown) => e instanceof StoreError && e.kind === "not_found",
    );
  });

  it("getStream of wrong bytes delivers the earlier chunks then errors hash_mismatch at the end", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const hash = sha(enc("right"));
    await store.put(enc("right"));
    await writeFile(join(root, "sha256", hash), enc("wrong bytes"));
    const reader = (await store.getStream(hash)).getReader();
    await assert.rejects(async () => {
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    }, mismatch);
  });

  it("getStream holds the last chunk back from a mismatched multi-chunk source", async () => {
    const hash = sha(enc("aabbcc"));
    const adapter: StoreAdapter = {
      scheme: "mem",
      open: () => ({
        describe: async () => ({ identity: "t", auth: "none" }),
        get: async () => enc("unused"),
        has: async () => true,
        getStream: async () => chunked(enc("aa"), enc("bb"), enc("cx")),
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("mem://x");
    const reader = (await store.getStream(hash)).getReader();
    assert.deepEqual((await reader.read()).value, enc("aa"));
    assert.deepEqual((await reader.read()).value, enc("bb"));
    await assert.rejects(reader.read(), mismatch);
  });

  it("putFile returns the sha256 and the blob is readable", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const source = join(await fresh(), "in.bin");
    const bytes = enc("file contents");
    await writeFile(source, bytes);
    const hash = await store.putFile(source);
    assert.equal(hash, sha(bytes));
    assert.deepEqual(await store.get(hash), bytes);
    await assert.rejects(
      store.putFile(join(root, "nope")),
      (e: unknown) => e instanceof StoreError && e.kind === "invalid_input",
    );
  });

  it("getFile writes the file after a clean end", async () => {
    const store = await openFile(await fresh());
    const bytes = enc("to a file");
    const hash = await store.put(bytes);
    const folder = await fresh();
    const path = join(folder, "out.bin");
    await store.getFile(hash, path);
    assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
    assert.deepEqual(await readdir(folder), ["out.bin"]);
  });

  it("getFile of wrong bytes leaves the destination untouched and no stray temp file", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const hash = sha(enc("right"));
    await store.put(enc("right"));
    await writeFile(join(root, "sha256", hash), enc("wrong"));
    const folder = await fresh();
    const path = join(folder, "out.bin");
    await writeFile(path, enc("before"));
    await assert.rejects(store.getFile(hash, path), mismatch);
    assert.equal(await readFile(path, "utf8"), "before");
    assert.deepEqual(await readdir(folder), ["out.bin"]);

    const fresh2 = join(folder, "new.bin");
    await assert.rejects(store.getFile(hash, fresh2), mismatch);
    assert.equal(await exists(fresh2), false);
    assert.deepEqual(await readdir(folder), ["out.bin"]);
  });

  it("streams 8 MiB through the file adapter", async () => {
    const root = await fresh();
    const store = await openFile(root);
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    const chunks = Array.from({ length: 8 }, () => chunk);
    const hash = sha(new Uint8Array(Buffer.concat(chunks)));
    await store.putStream(hash, chunked(...chunks), { size: 8 * 1024 * 1024 });
    assert.equal((await stat(join(root, "sha256", hash))).size, 8 * 1024 * 1024);
    const back = await readAll(await store.getStream(hash));
    assert.equal(sha(back), hash);
  });

  it("buffer put and get stay", async () => {
    const store = await openFile(await fresh());
    const hash = await store.put(enc("buffer"));
    assert.deepEqual(await store.get(hash), enc("buffer"));
  });
});

describe("one-shot sources", () => {
  it("a second read of the source is unavailable", async () => {
    const adapter: StoreAdapter = {
      scheme: "mem",
      open: () => ({
        describe: async () => ({ identity: "t", auth: "none" }),
        get: async () => enc(""),
        has: async () => false,
        putStream: async (_hash, source) => {
          await readAll(source());
          source();
        },
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("mem://x");
    const bytes = enc("once");
    await assert.rejects(
      store.putStream(sha(bytes), chunked(bytes), { size: bytes.length }),
      (e: unknown) => e instanceof StoreError && e.kind === "unavailable",
    );
  });
});

describe("https store streaming through the registry fallbacks", () => {
  const bytes = enc("served over https");
  const hash = sha(bytes);
  const stub = ((input: string | URL | Request) =>
    Promise.resolve(
      new URL(String(input)).pathname === `/base/sha256/${hash}`
        ? new Response(bytes, { status: 200 })
        : new Response(
            new URL(String(input)).pathname.endsWith("sha256/".concat("f".repeat(64)))
              ? enc("tampered")
              : null,
            { status: new URL(String(input)).pathname.endsWith("f".repeat(64)) ? 200 : 404 },
          ),
    )) as typeof fetch;
  const open = () =>
    new StoreRegistry({ builtIns: false, fetch: stub })
      .registerAdapter(httpsAdapter)
      .open("https://media.example.test/base/");

  it("getStream returns the bytes", async () => {
    const store = await open();
    assert.deepEqual(await readAll(await store.getStream(hash)), bytes);
  });

  it("getStream hands out the response body's chunks before the body has ended", async () => {
    const parts = [enc("first chunk "), enc("second chunk "), enc("last chunk")];
    const whole = enc("first chunk second chunk last chunk");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(parts[0] as Uint8Array);
        controller.enqueue(parts[1] as Uint8Array);
        await held;
        controller.enqueue(parts[2] as Uint8Array);
        controller.close();
      },
    });
    const store = await new StoreRegistry({
      builtIns: false,
      fetch: (async () => new Response(body, { status: 200 })) as typeof fetch,
    })
      .registerAdapter(httpsAdapter)
      .open("https://media.example.test/base/");
    const reader = (await store.getStream(sha(whole))).getReader();
    assert.deepEqual((await reader.read()).value, parts[0]);
    release();
    const rest: Uint8Array[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest.push(r.value);
    assert.deepEqual(Buffer.concat(rest), Buffer.from(enc("second chunk last chunk")));
  });

  it("getStream of a hash the server answers with other bytes errors hash_mismatch at its end", async () => {
    const store = await open();
    await assert.rejects(readAll(await store.getStream("f".repeat(64))), mismatch);
  });

  it("getStream of an absent hash is not_found", async () => {
    const store = await open();
    await assert.rejects(
      store.getStream("e".repeat(64)),
      (e: unknown) => e instanceof StoreError && e.kind === "not_found",
    );
  });

  it("getFile writes after a clean end and leaves the path untouched on a mismatch", async () => {
    const store = await open();
    const folder = await fresh();
    const good = join(folder, "good.bin");
    await store.getFile(hash, good);
    assert.deepEqual(new Uint8Array(await readFile(good)), bytes);
    const bad = join(folder, "bad.bin");
    await assert.rejects(store.getFile("f".repeat(64), bad), mismatch);
    assert.deepEqual(await readdir(folder), ["good.bin"]);
  });

  it("putStream and putFile are unsupported on a read-only store", async () => {
    const store = await open();
    const unsupported = (e: unknown) => e instanceof StoreError && e.kind === "unsupported";
    await assert.rejects(
      store.putStream(hash, chunked(bytes), { size: bytes.length }),
      unsupported,
    );
    await assert.rejects(store.putFile(join(await fresh(), "x")), unsupported);
  });
});
