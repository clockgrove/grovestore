import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { runStoreSuite, withStoreFaults } from "../src/blob-store-suite.ts";
import { createTieredAdapter, type TieredStoreOptions } from "../src/blob-store-tiered.ts";
import { type BlobStore, type StoreAdapter, StoreError, openBlobStore } from "../src/blob-store.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);
const kindOf = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

async function child(
  adapter: StoreAdapter = fileAdapter,
): Promise<{ dir: string; store: BlobStore }> {
  const dir = await tempDir("blob-tiered-");
  dirs.push(dir);
  return { dir, store: await openBlobStore(pathToFileURL(dir).href, { adapters: [adapter] }) };
}

async function plant(dir: string, hash: string, bytes: Uint8Array): Promise<void> {
  await mkdir(join(dir, "sha256"), { recursive: true });
  await writeFile(join(dir, "sha256", hash), bytes);
}

async function collect<T>(items: AsyncIterable<T> | undefined): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items ?? []) all.push(item);
  return all;
}

type Rule = Pick<TieredStoreOptions, "maxFirstBytes" | "route">;

async function tiered(a: BlobStore, b: BlobStore, rule: Rule): Promise<BlobStore> {
  const adapter = createTieredAdapter({ first: a, second: b, ...rule });
  return openBlobStore("tiered:", { adapters: [adapter] });
}

const bySize: Rule = { maxFirstBytes: 1024 };
const byRule: Rule = { route: ({ size }) => (size < 500 ? "first" : "second") };

describe("tiered store", () => {
  for (const [name, rule, first] of [
    ["maxFirstBytes", bySize, (size: number) => size <= 1024],
    ["route", byRule, (size: number) => size < 500],
  ] as const) {
    it(`passes the store suite with ${name}`, async () => {
      const [a, b] = [await child(), await child()];
      const adapter = createTieredAdapter({ first: a.store, second: b.store, ...rule });
      const report = await runStoreSuite({
        adapter,
        uri: "tiered:",
        place: (hash, bytes) => plant(first(bytes.length) ? a.dir : b.dir, hash, bytes),
      });
      const lines = report.checks.map(
        (c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`,
      );
      assert.equal(report.passed, true, lines.join("\n"));
    });
  }

  it("sends blobs by size and reads and lists them from both", async () => {
    const [a, b] = [await child(), await child()];
    const store = await tiered(a.store, b.store, { maxFirstBytes: 10 });
    const small = enc("small");
    const large = enc("a much larger blob");
    const smallHash = await store.put(small);
    const largeHash = await store.put(large);
    assert.equal(await a.store.has(smallHash), true);
    assert.equal(await b.store.has(smallHash), false);
    assert.equal(await a.store.has(largeHash), false);
    assert.equal(await b.store.has(largeHash), true);
    assert.deepEqual(await store.get(smallHash), small);
    assert.deepEqual(await store.get(largeHash), large);
    assert.equal(await store.has(largeHash), true);
    assert.equal((await store.stat(largeHash)).size, large.length);
    assert.equal(await new Response(await store.getStream(largeHash)).text(), "a much larger blob");
    const range = await store.getRangeUnverified?.(largeHash, { offset: 2, length: 4 });
    assert.equal(await new Response(range).text(), "much");
    assert.deepEqual(await collect(store.list?.()), [smallHash, largeHash].sort());
    assert.equal(await store.remove?.(largeHash), true);
    assert.equal(await b.store.has(largeHash), false);
    await assert.rejects(store.get(sha(enc("nowhere"))), kindOf("not_found"));
  });

  it("sends blobs by the rule it is given", async () => {
    const [a, b] = [await child(), await child()];
    const seen: { hash: string; size: number }[] = [];
    const store = await tiered(a.store, b.store, {
      route: (blob) => {
        seen.push(blob);
        return blob.hash < "8" ? "first" : "second";
      },
    });
    for (const text of ["one", "two", "three", "four", "five", "six"]) {
      const bytes = enc(text);
      const hash = await store.put(bytes);
      assert.deepEqual(seen.at(-1), { hash, size: bytes.length });
      assert.equal(await a.store.has(hash), hash < "8");
      assert.equal(await b.store.has(hash), hash >= "8");
      assert.deepEqual(await store.get(hash), bytes);
    }
    const streamed = enc("streamed");
    const hash = sha(streamed);
    await store.putStream(hash, new Blob([streamed]).stream(), { size: streamed.length });
    assert.deepEqual(await store.get(hash), streamed);
  });

  it("finds a blob put directly into the second store", async () => {
    const [a, b] = [await child(), await child()];
    const hash = await b.store.put(enc("elsewhere"));
    const store = await tiered(a.store, b.store, { maxFirstBytes: 100 });
    assert.deepEqual(await store.get(hash), enc("elsewhere"));
    assert.equal(await store.has(hash), true);
  });

  it("rejects a route that answers wrongly or throws", async () => {
    const [a, b] = [await child(), await child()];
    const wrong = await tiered(a.store, b.store, { route: (() => "third") as never });
    await assert.rejects(wrong.put(enc("x")), kindOf("invalid_input"));
    const failing = await tiered(a.store, b.store, {
      route: () => {
        throw new Error("boom");
      },
    });
    await assert.rejects(failing.put(enc("x")), kindOf("invalid_input"));
  });

  it("does not hide a failure other than not_found", async () => {
    const [a, b] = [await child(), await child()];
    const hash = await b.store.put(enc("in b"));
    const broken = await openBlobStore(pathToFileURL(a.dir).href, {
      adapters: [
        withStoreFaults(fileAdapter, (call) =>
          call.operation === "get" ? "unavailable" : undefined,
        ),
      ],
    });
    const store = await tiered(broken, b.store, { maxFirstBytes: 100 });
    await assert.rejects(store.get(hash), kindOf("unavailable"));
  });

  it("needs exactly one of maxFirstBytes and route", async () => {
    const [a, b] = [await child(), await child()];
    const make = (rule: Rule) => () =>
      createTieredAdapter({ first: a.store, second: b.store, ...rule });
    assert.throws(make({}), kindOf("invalid_input"));
    assert.throws(make({ maxFirstBytes: 1, route: () => "first" }), kindOf("invalid_input"));
    assert.throws(make({ maxFirstBytes: -1 }), kindOf("invalid_input"));
    assert.throws(make({ maxFirstBytes: 1.5 }), kindOf("invalid_input"));
  });

  it("describes what the combination can do", async () => {
    const readOnly: StoreAdapter = {
      scheme: "ro",
      async open(uri, context) {
        const backend = await memoryAdapter.open(uri, context);
        return { ...backend, put: undefined, putStream: undefined, remove: undefined };
      },
    };
    const writable = (await child()).store;
    const viewer = await openBlobStore("ro:", { adapters: [readOnly] });
    const described = await (await tiered(writable, viewer, bySize)).describe();
    assert.equal(described.operations.put.state, "unsupported");
    assert.equal(described.operations.get.state, "allowed");
    assert.equal(described.operations.share.state, "unsupported");
    assert.equal(described.operations.upload.state, "unsupported");
    assert.ok(described.identity.includes(" + "));
  });
});
