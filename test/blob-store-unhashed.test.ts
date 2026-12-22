import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import {
  type BlobStore,
  type CredentialAnswer,
  openBlobStore,
  type StoreAdapter,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { blockHash, CEILING, generatedStream, MiB, SIZES } from "./helpers/memory.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function fresh(): Promise<string> {
  const dir = await tempDir("blob-unhashed-");
  dirs.push(dir);
  return dir;
}

async function open(dir: string): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
}

function data(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

function chunked(bytes: Uint8Array, chunk: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

type Probe = { cancelled: boolean; reason: unknown; reads: number };

/** Sends `chunks`, then runs `after` on the next pull; `after` returns what the pull does (default: stay paused). */
function source(
  chunks: Uint8Array[],
  after?: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void,
): { stream: ReadableStream<Uint8Array>; probe: Probe } {
  const probe: Probe = { cancelled: false, reason: undefined, reads: 0 };
  let next = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        probe.reads++;
        if (next < chunks.length) return controller.enqueue(chunks[next++] as Uint8Array);
        if (after) await after(controller);
        else controller.close();
      },
      cancel(reason) {
        probe.cancelled = true;
        probe.reason = reason;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, probe };
}

const kindOf = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

async function emptyOf(root: string, temp: string, store: BlobStore): Promise<void> {
  assert.deepEqual(await readdir(temp), []);
  const names = await readdir(root, { recursive: true });
  assert.deepEqual(
    names.filter((name) => name.endsWith(".tmp")),
    [],
  );
  const listed: string[] = [];
  for await (const hash of store.list?.() ?? []) listed.push(hash);
  assert.deepEqual(listed, []);
}

describe("putStreamUnhashed", () => {
  it("stores a stream of unknown hash and size on the file store", async () => {
    const root = await fresh();
    const temp = await fresh();
    const store = await open(root);
    const bytes = data(3 * MiB + 12345);
    const stored = await store.putStreamUnhashed(chunked(bytes, 100_000), { tempDir: temp });
    assert.deepEqual(stored, { hash: sha(bytes), size: bytes.length });
    assert.deepEqual(await store.get(stored.hash), bytes);
    assert.deepEqual(await readdir(temp), []);

    const empty = await store.putStreamUnhashed(chunked(new Uint8Array(0), 10), { tempDir: temp });
    assert.deepEqual(empty, { hash: sha(new Uint8Array(0)), size: 0 });
    assert.equal((await store.get(empty.hash)).length, 0);
    assert.deepEqual(await readdir(temp), []);
  });

  it("stores a stream on the s3, az and gs stores", async (t: TestContext) => {
    const bytes = data(MiB + 777, 3);
    const expected = { hash: sha(bytes), size: bytes.length };
    const check = async (store: BlobStore, temp: string) => {
      assert.deepEqual(
        await store.putStreamUnhashed(chunked(bytes, 64 * 1024), { tempDir: temp }),
        expected,
      );
      assert.deepEqual(await store.get(expected.hash), bytes);
      assert.deepEqual(await readdir(temp), []);
    };

    const { createS3Adapter } = await import("../src/blob-store-s3.ts");
    const { createS3Stub } = await import("./helpers/s3-stub.ts");
    const s3 = await new StoreRegistry({ builtIns: false })
      .registerAdapter(createS3Adapter({ requestHandler: createS3Stub("aws") }))
      .registerCredentialSource({
        name: "keys",
        resolve: async () => ({
          kind: "key",
          id: "AKIASTUBKEYID0123456",
          secret: "stub/Secret+Key/ThatMustNeverAppear0123456789",
        }),
      })
      .open("s3://bucket/pre/fix");
    await check(s3, await fresh());

    const az = await azStub(t);
    const key: CredentialAnswer = {
      kind: "accountKey",
      accountKey: Buffer.alloc(32, 42).toString("base64"),
      identity: "alice",
    };
    await check(
      await openBlobStore("az://account/container/pre", {
        adapters: [createAzAdapter(az.transport)],
        credentialSources: [{ name: "test", resolve: async () => key }],
      }),
      await fresh(),
    );

    const gs = await gsStub(t);
    const account: CredentialAnswer = {
      kind: "serviceAccount",
      projectId: "gs-tests",
      clientEmail: "test@example.invalid",
      privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ format: "pem", type: "pkcs8" })
        .toString(),
    };
    await check(
      await openBlobStore("gs://my-bucket/pre", {
        adapters: [gs.adapter],
        credentialSources: [{ name: "gs", resolve: async () => account }],
      }),
      await fresh(),
    );
  });

  it("stores a stream in flat memory", { timeout: 900_000 }, async () => {
    const collect = runInNewContext("gc") as () => void;
    const used = () => {
      const m = process.memoryUsage();
      return m.heapUsed + m.arrayBuffers;
    };
    const store = await open(await fresh());
    const temp = await fresh();
    const peaks: number[] = [];
    for (const size of SIZES) {
      collect();
      await new Promise((resolve) => setTimeout(resolve, 50));
      collect();
      const baseline = used();
      let peak = baseline;
      const sampler = setInterval(() => {
        peak = Math.max(peak, used());
      }, 10);
      let stored: { hash: string; size: number };
      try {
        stored = await store.putStreamUnhashed(generatedStream(size), { tempDir: temp });
      } finally {
        clearInterval(sampler);
      }
      assert.deepEqual(stored, { hash: blockHash(size), size });
      peaks.push(peak - baseline);
      console.log(`unhashed ${size / MiB} MiB: peak ${((peak - baseline) / MiB).toFixed(1)} MiB`);
      assert.equal(await store.remove?.(stored.hash), true);
    }
    assert.ok(CEILING < SIZES[0]);
    for (const peak of peaks) assert.ok(peak < CEILING, `peak ${peak / MiB} MiB`);
  });

  it("a stream that breaks leaves nothing under a key and no temporary file", async () => {
    const root = await fresh();
    const temp = await fresh();
    const store = await open(root);
    const chunks = [data(1000, 1), data(2000, 2), data(3000, 3)];
    const full = new Uint8Array(6000);
    full.set(chunks[0] as Uint8Array);
    full.set(chunks[1] as Uint8Array, 1000);
    full.set(chunks[2] as Uint8Array, 3000);
    const { stream } = source(chunks, () => {
      throw new Error("connection reset");
    });
    await assert.rejects(
      store.putStreamUnhashed(stream, { tempDir: temp }),
      kindOf("invalid_input"),
    );
    assert.equal(await store.has(sha(full)), false);
    await emptyOf(root, temp, store);
  });

  it("an aborted call leaves nothing under a key and no temporary file", async () => {
    const root = await fresh();
    const temp = await fresh();
    const store = await open(root);
    const reason = new Error("stop now");
    const controller = new AbortController();
    const { stream, probe } = source([data(1000), data(1000, 2)], () => {
      setTimeout(() => controller.abort(reason), 10);
      return new Promise<void>(() => {});
    });
    await assert.rejects(
      store.putStreamUnhashed(stream, { tempDir: temp, signal: controller.signal }),
      (error) => error === reason,
    );
    assert.equal(probe.cancelled, true);
    await emptyOf(root, temp, store);

    const early = new AbortController();
    early.abort(reason);
    await assert.rejects(
      store.putStreamUnhashed(chunked(data(10), 5), { tempDir: temp, signal: early.signal }),
      (error) => error === reason,
    );
    await emptyOf(root, temp, store);
  });

  it("an aborted call does not wait for a source whose cancel never settles", {
    timeout: 5000,
  }, async () => {
    const root = await fresh();
    const temp = await fresh();
    const store = await open(root);
    const reason = new Error("stop now");
    const controller = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          setTimeout(() => controller.abort(reason), 10);
          return new Promise<void>(() => {});
        },
        cancel() {
          cancelled = true;
          return new Promise<void>(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    await assert.rejects(
      store.putStreamUnhashed(stream, { tempDir: temp, signal: controller.signal }),
      (error) => error === reason,
    );
    assert.equal(cancelled, true);
    await emptyOf(root, temp, store);
  });

  it("rejects a locked stream with invalid_input", async () => {
    const temp = await fresh();
    const store = await open(await fresh());
    const stream = chunked(data(10), 5);
    stream.getReader();
    await assert.rejects(
      store.putStreamUnhashed(stream, { tempDir: temp }),
      kindOf("invalid_input"),
    );
    assert.deepEqual(await readdir(temp), []);
  });

  it("an abort during the send leaves nothing under a key and no temporary file", async () => {
    const temp = await fresh();
    let sending: () => void = () => {};
    const started = new Promise<void>((resolve) => (sending = resolve));
    const adapter: StoreAdapter = {
      scheme: "slow",
      open: () => ({
        describe: async () => ({ identity: "slow", auth: "none" }),
        get: async () => {
          throw new StoreError("not_found", "absent");
        },
        has: async () => false,
        put: async () => {},
        putStream: (_hash, _source, options) =>
          new Promise<void>((_, reject) => {
            sending();
            options.signal?.addEventListener("abort", () => reject(options.signal?.reason));
          }),
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("slow://x");
    const reason = new Error("stop sending");
    const controller = new AbortController();
    const call = store.putStreamUnhashed(chunked(data(5000), 1000), {
      tempDir: temp,
      signal: controller.signal,
    });
    await started;
    assert.equal((await readdir(temp)).length, 1);
    controller.abort(reason);
    await assert.rejects(call, (error) => error === reason);
    assert.deepEqual(await readdir(temp), []);
  });

  it("maxSize caps the stream", async () => {
    const root = await fresh();
    const temp = await fresh();
    const store = await open(root);
    const bytes = data(5000);
    assert.deepEqual(
      await store.putStreamUnhashed(chunked(bytes, 1000), { tempDir: temp, maxSize: 5000 }),
      { hash: sha(bytes), size: 5000 },
    );
    assert.deepEqual(await readdir(temp), []);

    const over = data(5001, 2);
    const { stream, probe } = source(
      [over.slice(0, 2500), over.slice(2500)],
      () => new Promise<void>(() => {}),
    );
    await assert.rejects(
      store.putStreamUnhashed(stream, { tempDir: temp, maxSize: 5000 }),
      (e: unknown) =>
        e instanceof StoreError && e.kind === "invalid_input" && e.details?.maxSize === 5000,
    );
    assert.equal(probe.cancelled, true);
    assert.equal(await store.has(sha(over)), false);
    assert.deepEqual(await readdir(temp), []);
    assert.equal(
      (await readdir(root, { recursive: true })).filter((name) => name.endsWith(".tmp")).length,
      0,
    );
  });

  it("tempDir is where the bytes wait", async () => {
    const root = await fresh();
    const temp = await fresh();
    const store = await open(root);
    let waiting: string[] = [];
    const { stream } = source([data(1000), data(1000, 2)], async (controller) => {
      waiting = await readdir(temp);
      controller.close();
    });
    await store.putStreamUnhashed(stream, { tempDir: temp });
    assert.equal(waiting.length, 1);
    assert.match(waiting[0] ?? "", /\.tmp$/);
    assert.deepEqual(await readdir(temp), []);

    const missing = join(temp, "absent");
    await assert.rejects(
      store.putStreamUnhashed(chunked(data(10), 5), { tempDir: missing }),
      (e: unknown) =>
        e instanceof StoreError &&
        e.kind === "invalid_input" &&
        (e.details?.code === "ENOENT" || (e.cause as NodeJS.ErrnoException)?.code === "ENOENT"),
    );
    await mkdir(missing);
    assert.equal(
      (await store.putStreamUnhashed(chunked(data(10), 5), { tempDir: missing })).size,
      10,
    );
    assert.deepEqual(await readdir(missing), []);
  });

  it("a temporary file that changed before the send fails hash_mismatch and stores nothing", async () => {
    const temp = await fresh();
    const stored = new Map<string, Uint8Array>();
    const adapter: StoreAdapter = {
      scheme: "mem",
      open: () => ({
        describe: async () => ({ identity: "mem", auth: "none" }),
        get: async (hash) => {
          const bytes = stored.get(hash);
          if (!bytes) throw new StoreError("not_found", "absent");
          return bytes;
        },
        has: async (hash) => stored.has(hash),
        put: async (hash, bytes) => {
          stored.set(hash, bytes);
        },
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("mem://x");
    const { stream } = source([new TextEncoder().encode("hello")], async (controller) => {
      const [name] = await readdir(temp);
      await appendFile(join(temp, name ?? ""), "!");
      controller.close();
    });
    await assert.rejects(
      store.putStreamUnhashed(stream, { tempDir: temp }),
      kindOf("hash_mismatch"),
    );
    assert.equal(stored.size, 0);
    assert.deepEqual(await readdir(temp), []);
  });

  it("rejects an invalid maxSize or tempDir before reading the stream", async () => {
    const store = await open(await fresh());
    const bad: Record<string, unknown>[] = [
      { maxSize: -1 },
      { maxSize: 1.5 },
      { maxSize: "1" },
      { tempDir: "" },
    ];
    for (const options of bad) {
      const { probe, stream } = source([data(10)]);
      await assert.rejects(
        store.putStreamUnhashed(stream, options as never),
        kindOf("invalid_input"),
        JSON.stringify(options),
      );
      assert.equal(probe.reads, 0);
    }
  });

  it("a read-only store rejects putStreamUnhashed with unsupported", async () => {
    const adapter: StoreAdapter = {
      scheme: "ro",
      open: () => ({
        describe: async () => ({ identity: "ro", auth: "none" }),
        get: async () => {
          throw new StoreError("not_found", "absent");
        },
        has: async () => false,
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("ro://x");
    await assert.rejects(
      store.putStreamUnhashed(chunked(data(10), 5), { tempDir: await fresh() }),
      kindOf("unsupported"),
    );
  });

  it("passes refresh to the backend when storing held bytes", async () => {
    const stored = new Map<string, Uint8Array>();
    const asked: boolean[] = [];
    const adapter: StoreAdapter = {
      scheme: "held",
      open: () => ({
        describe: async () => ({ identity: "held", auth: "none" }),
        get: async (hash) => {
          const bytes = stored.get(hash);
          if (!bytes) throw new StoreError("not_found", "absent");
          return bytes;
        },
        has: async (hash) => stored.has(hash),
        putStream: async (hash, source, options) => {
          asked.push(options.refresh === true);
          const chunks: Uint8Array[] = [];
          for await (const chunk of source()) chunks.push(chunk);
          stored.set(hash, Buffer.concat(chunks));
        },
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("held://x");
    const bytes = data(1000);
    const tempDir = await fresh();
    await store.putStreamUnhashed(chunked(bytes, 100), { tempDir });
    const result = await store.putStreamUnhashed(chunked(bytes, 100), { refresh: true, tempDir });
    assert.deepEqual(result, { hash: sha(bytes), size: bytes.length });
    assert.deepEqual(asked, [false, true]);
  });

  it("a backend that reads the source twice restarts the write from the start", async () => {
    const stored = new Map<string, Uint8Array>();
    let calls = 0;
    const adapter: StoreAdapter = {
      scheme: "twice",
      open: () => ({
        describe: async () => ({ identity: "twice", auth: "none" }),
        get: async (hash) => {
          const bytes = stored.get(hash);
          if (!bytes) throw new StoreError("not_found", "absent");
          return bytes;
        },
        has: async (hash) => stored.has(hash),
        putStream: async (hash, source) => {
          calls++;
          // The first attempt reads part of the stream and gives up, as s3 does after a 409.
          const first = source().getReader();
          await first.read();
          await first.cancel();
          const chunks: Uint8Array[] = [];
          for await (const chunk of source()) chunks.push(chunk);
          stored.set(hash, Buffer.concat(chunks));
        },
      }),
    };
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("twice://x");
    const bytes = data(100_000);
    const result = await store.putStreamUnhashed(chunked(bytes, 1000), { tempDir: await fresh() });
    assert.deepEqual(result, { hash: sha(bytes), size: bytes.length });
    assert.equal(calls, 1);
    assert.deepEqual(new Uint8Array(stored.get(sha(bytes)) ?? []), bytes);
  });
});
