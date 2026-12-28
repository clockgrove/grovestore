import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { createFallbackAdapter, type FallbackStoreOptions } from "../src/blob-store-combine.ts";
import { localFiles } from "../src/blob-store-local.ts";
import { blockHash, CEILING, generatedStream, SIZES } from "./helpers/memory.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { isRuleError, withRules } from "../src/blob-store-rules.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { type FaultCall, runStoreSuite, withStoreFaults } from "../src/blob-store-suite.ts";
import {
  type BlobStore,
  type StoreAdapter,
  StoreError,
  type StoreErrorKind,
  openBlobStore,
} from "../src/blob-store.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);
const kindOf = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

async function folder(): Promise<string> {
  const dir = await tempDir("blob-fallback-");
  dirs.push(dir);
  return dir;
}

type Fault = (call: FaultCall) => StoreErrorKind | undefined;

/** A file store in a fresh folder; `fault.on` makes chosen calls fail. */
async function child(): Promise<{
  dir: string;
  store: BlobStore;
  fault: { on: Fault | undefined };
}> {
  const dir = await folder();
  const fault: { on: Fault | undefined } = { on: undefined };
  const adapter = withStoreFaults(fileAdapter, (call) => fault.on?.(call));
  const store = await openBlobStore(pathToFileURL(dir).href, { adapters: [adapter] });
  return { dir, store, fault };
}

async function plant(dir: string, hash: string, bytes: Uint8Array): Promise<void> {
  await mkdir(join(dir, "sha256"), { recursive: true });
  await writeFile(join(dir, "sha256", hash), bytes);
}

async function combine(
  stores: BlobStore[],
  options: Omit<FallbackStoreOptions, "stores"> = {},
): Promise<BlobStore> {
  const adapter = createFallbackAdapter({ stores, ...options });
  return openBlobStore(`${options.scheme ?? "fallback"}:`, { adapters: [adapter] });
}

async function collect<T>(items: AsyncIterable<T> | undefined): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items ?? []) all.push(item);
  return all;
}

const unavailable: Fault = () => "unavailable";

describe("fallback store", () => {
  it("keeps an accepted fallback stream below the memory ceiling", async () => {
    const main = (await child()).store;
    const copy = (await child()).store;
    const store = await combine([main, copy], { write: "all" });
    const size = SIZES[0];
    const hash = blockHash(size);
    const used = () => {
      const { heapUsed, arrayBuffers } = process.memoryUsage();
      return heapUsed + arrayBuffers;
    };
    const baseline = used();
    let peak = baseline;
    const source = generatedStream(size).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          peak = Math.max(peak, used());
          controller.enqueue(chunk);
        },
      }),
    );
    assert.equal(await store.putStream(hash, source, { size }), hash);
    assert.ok(peak - baseline < CEILING, `upload retained ${peak - baseline} bytes`);
    for (const child of [main, copy]) assert.equal((await child.stat(hash)).size, size);
  });

  for (const operation of ["write", "close"] as const) {
    it(`reports fallback replay disk errors during ${operation}`, async (t) => {
      const store = await combine([await openBlobStore("memory:"), await openBlobStore("memory:")]);
      const create = localFiles.createTemp;
      assert.ok(create);
      t.after(() => {
        localFiles.createTemp = create;
      });
      localFiles.createTemp = async (dir) => {
        const file = await create(dir);
        return {
          ...file,
          async [operation]() {
            if (operation === "close") await file.close();
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          },
        };
      };
      const bytes = enc("upload");
      await assert.rejects(
        store.putStream(sha(bytes), new Blob([bytes]).stream(), { size: bytes.length }),
        {
          kind: "unavailable",
          details: { operation: "put", tempDir: localFiles.tempDir?.(), code: "ENOSPC" },
        },
      );
    });
  }

  it("reports complete fallback mismatch details for an oversized stream", async () => {
    const store = await combine([await openBlobStore("memory:"), await openBlobStore("memory:")]);
    const bytes = new Uint8Array(400_000);
    const size = 100_000;
    const hash = sha(bytes.subarray(0, size));
    let offset = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(bytes.subarray(offset, offset + 50_000));
        offset += 50_000;
        if (offset === bytes.length) controller.close();
      },
    });
    await assert.rejects(store.putStream(hash, source, { size }), {
      kind: "hash_mismatch",
      details: { hash, actual: sha(bytes), size, actualSize: bytes.length },
    });
  });

  for (const write of ["all", "first"] as const) {
    for (const input of ["bytes", "File", "putFile", "stream", "putStream"] as const) {
      it(`refused fallback writes leave no copy for ${input} with write ${write}`, async () => {
        const main = withRules((await child()).store, { checks: [() => false] });
        const copy = (await child()).store;
        const store = await combine([main, copy], { write });
        const bytes = enc("refused");
        const hash = sha(bytes);
        const file = new File([bytes], "input");
        const path = join(await folder(), file.name);
        await writeFile(path, bytes);
        const put = {
          bytes: () => store.put(bytes),
          File: () => store.put(file),
          putFile: () => store.putFile(path),
          stream: () => store.put(file.stream()),
          putStream: () => store.putStream(hash, file.stream(), { size: file.size }),
        };
        await assert.rejects(put[input](), isRuleError);
        assert.equal(await store.has(hash), false);
        assert.equal(await copy.has(hash), false);
        await assert.rejects(store.get(hash), kindOf("not_found"));
      });
    }

    it(`keeps an existing fallback copy untouched with write ${write}`, async () => {
      const main = withRules((await child()).store, { maxSize: 1 });
      const copy = await child();
      const bytes = enc("already present");
      const hash = await copy.store.put(bytes);
      const store = await combine([main, copy.store], { write });
      const calls: string[] = [];
      copy.fault.on = ({ operation }) => {
        calls.push(operation);
        return undefined;
      };
      await assert.rejects(
        store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
        isRuleError,
      );
      assert.deepEqual(calls, []);
      assert.deepEqual(await store.get(hash), bytes);
    });

    it(`sends an accepted fallback stream in order with write ${write}`, async () => {
      const children = [await child(), await child(), await child()];
      const store = await combine(
        children.map((c) => c.store),
        { write },
      );
      const bytes = new Uint8Array(1024 * 1024).fill(42);
      const hash = sha(bytes);
      const starts: number[] = [];
      let offset = 0;
      for (const c of children) {
        c.fault.on = ({ operation }) => {
          if (operation === "get") return "forbidden";
          if (operation === "put") starts.push(offset);
          return undefined;
        };
      }
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(bytes.subarray(offset, offset + 16384));
          offset += 16384;
          if (offset === bytes.length) controller.close();
        },
      });
      assert.equal(await store.putStream(hash, stream, { size: bytes.length }), hash);
      assert.ok((starts[0] ?? bytes.length) < bytes.length);
      assert.deepEqual(starts.slice(1), [bytes.length, bytes.length]);
      for (const c of children) {
        c.fault.on = undefined;
        assert.deepEqual(await c.store.get(hash), bytes);
      }
    });

    it(`reports the required fallback stores with write ${write}`, async () => {
      const main = (await child()).store;
      const copy = await child();
      copy.fault.on = ({ operation }) => (operation === "put" ? "forbidden" : undefined);
      await assert.rejects(copy.store.put(enc("probe")), kindOf("forbidden"));
      const store = await combine([main, copy.store], { write });
      assert.equal(
        (await store.describe()).operations.put.state,
        write === "all" ? "denied" : "allowed",
      );
      const bytes = enc("accepted");
      const hash = sha(bytes);
      const result = store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length });
      if (write === "all") await assert.rejects(result, kindOf("forbidden"));
      else assert.equal(await result, hash);
      assert.equal(await main.has(hash), true);
      assert.equal(await copy.store.has(hash), false);
    });

    it(`passes the store suite with write ${write}`, async () => {
      const children = [await child(), await child()];
      const adapter = createFallbackAdapter({ stores: children.map((c) => c.store), write });
      const report = await runStoreSuite({
        adapter,
        uri: "fallback:",
        place: async (hash, bytes) => {
          for (const c of children) await plant(c.dir, hash, bytes);
        },
      });
      const lines = report.checks.map(
        (c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`,
      );
      assert.equal(report.passed, true, lines.join("\n"));
    });
  }

  it("needs at least one store", () => {
    assert.throws(() => createFallbackAdapter({ stores: [] }), kindOf("invalid_input"));
  });

  it("reads from the next store when the first is unavailable", async () => {
    const [a, b] = [await child(), await child()];
    const bytes = enc("only in b");
    const hash = await b.store.put(bytes);
    a.fault.on = unavailable;
    const store = await combine([a.store, b.store]);
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(await store.has(hash), true);
    assert.equal((await store.stat(hash)).size, bytes.length);
    assert.equal(await new Response(await store.getStream(hash)).text(), "only in b");
    const range = await store.getRangeUnverified?.(hash, { offset: 5, length: 2 });
    assert.equal(await new Response(range).text(), "in");
  });

  it("does not answer has with false when a store that failed may hold the blob", async () => {
    const [a, b] = [await child(), await child()];
    const hash = await a.store.put(enc("only in a"));
    a.fault.on = unavailable;
    const store = await combine([a.store, b.store]);
    await assert.rejects(store.has(hash), kindOf("unavailable"));
    await assert.rejects(store.get(hash), kindOf("unavailable"));
  });

  it("reads from the next store when the first lacks the blob or holds damaged bytes", async () => {
    const [a, b] = [await child(), await child()];
    const bytes = enc("good copy");
    const hash = await b.store.put(bytes);
    const store = await combine([a.store, b.store]);
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(await new Response(await store.getStream(hash)).text(), "good copy");
    await plant(a.dir, hash, enc("damaged!!"));
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(await new Response(await store.getStream(hash)).text(), "good copy");
    await assert.rejects(store.get(sha(enc("nowhere"))), kindOf("not_found"));
    assert.equal(await store.has(sha(enc("nowhere"))), false);
  });

  it("falls over when a stream fails before its first byte", async () => {
    const [a, b] = [await child(), await child()];
    const bytes = new Uint8Array(100_000).fill(3);
    const hash = await b.store.put(bytes);
    const flaky: StoreAdapter = {
      scheme: "flaky",
      async open() {
        const backend = await memoryAdapter.open(new URL("memory:"), {} as never);
        return {
          ...backend,
          async getStream() {
            return new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.error(new StoreError("unavailable", "dropped"));
              },
            });
          },
        };
      },
    };
    const first = await openBlobStore("flaky:", { adapters: [flaky] });
    const store = await combine([first, a.store, b.store]);
    assert.deepEqual(
      new Uint8Array(await new Response(await store.getStream(hash)).arrayBuffer()),
      bytes,
    );
  });

  it("write all fails when one store is unavailable", async () => {
    const [a, b] = [await child(), await child()];
    b.fault.on = (call) => (call.operation === "put" ? "unavailable" : undefined);
    const store = await combine([a.store, b.store], { write: "all" });
    await assert.rejects(store.put(enc("both")), kindOf("unavailable"));
  });

  it("write first ignores a later store's failure but not the first's", async () => {
    const [a, b] = [await child(), await child()];
    const bytes = enc("first only");
    const store = await combine([a.store, b.store], { write: "first" });
    b.fault.on = unavailable;
    const hash = await store.put(bytes);
    assert.equal(await a.store.has(hash), true);
    b.fault.on = undefined;
    assert.equal(await b.store.has(hash), false);
    a.fault.on = unavailable;
    await assert.rejects(store.put(enc("other")), kindOf("unavailable"));
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    a.fault.on = undefined;
    b.fault.on = undefined;
    await assert.rejects(store.put(enc("late"), { signal: controller.signal }), /stop/);
  });

  it("lists from the main store", async () => {
    const [a, b] = [await child(), await child()];
    const inA = await a.store.put(enc("in a"));
    const inB = await b.store.put(enc("in b"));
    const store = await combine([a.store, b.store]);
    assert.deepEqual(await collect(store.list?.()), [inA]);
    assert.notEqual(inA, inB);
  });

  it("lists the next store only when an older list is accepted", async () => {
    const [a, b] = [await child(), await child()];
    const inB = await b.store.put(enc("in b"));
    a.fault.on = (call) => (call.operation === "list" ? "unavailable" : undefined);
    const strict = await combine([a.store, b.store]);
    await assert.rejects(collect(strict.list?.()), kindOf("unavailable"));
    const lenient = await combine([a.store, b.store], { olderList: true });
    assert.deepEqual(await collect(lenient.list?.()), [inB]);
    assert.equal((await collect(lenient.listEntries?.()))[0]?.hash, inB);
  });

  it("describes what the combination can do", async () => {
    const readOnly: StoreAdapter = {
      scheme: "ro",
      async open(uri, context) {
        const backend = await memoryAdapter.open(uri, context);
        return {
          ...backend,
          put: undefined,
          putStream: undefined,
          remove: undefined,
          removeIf: undefined,
        };
      },
    };
    const writable = (await child()).store;
    const viewer = await openBlobStore("ro:", { adapters: [readOnly] });
    const all = await (await combine([writable, viewer], { write: "all" })).describe();
    assert.equal(all.operations.put.state, "unsupported");
    assert.equal(all.operations.get.state, "allowed");
    assert.equal(all.operations.share.state, "unsupported");
    assert.equal(all.operations.upload.state, "unsupported");
    assert.ok(all.identity.includes(" + "));
    const first = await (await combine([writable, viewer], { write: "first" })).describe();
    assert.equal(first.operations.put.state, "allowed");
    assert.equal(first.operations.remove.state, "unsupported");
  });
});
