import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { HEAD_BYTES } from "../src/blob-store-sniff.ts";
import { openBlobStore, openFiles, syncStores, withRules } from "../src/core.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function store(t: TestContext) {
  const dir = await tempDir("sync-detection");
  t.after(() => cleanup(dir));
  return openBlobStore(pathToFileURL(dir).href, { adapters: [fileAdapter] });
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const types = ["image/png"];

test("sync preserves PNG declarations", async (t) => {
  const source = withRules(await store(t), { types });
  const target = withRules(await store(t), { types });
  const entries = [];
  for (const contentType of ["application/octet-stream", "image/jpeg", "text/plain"]) {
    entries.push(await openFiles(source).put(png, { contentType }));
  }
  await syncStores(source, target);
  for (const entry of entries) {
    assert.deepEqual(await openFiles(target).get(entry.id), entry);
    assert.deepEqual(Buffer.from(await target.get(entry.hash)), png);
  }
});

test("sync refuses shared disallowed bytes", async (t) => {
  const source = await store(t);
  const files = openFiles(source);
  const other = await files.put(png, { contentType: "image/png" });
  const shared = await files.put("unknown", { contentType: "image/png" });
  const denied = await files.put("unknown", { contentType: "text/plain" });
  for (const present of [false, true]) {
    const base = await store(t);
    if (present) await base.put("unknown");
    const target = withRules(base, { types });
    for (const dryRun of [true, false]) {
      await assert.rejects(syncStores(source, target, { dryRun }), { rule: "type" });
      assert.equal(await target.has(other.hash), false);
      assert.equal(await target.has(shared.hash), present);
      await assert.rejects(openFiles(target).get(denied.id), { kind: "not_found" });
    }
  }
});

test("sync enforces matchType across claims", async (t) => {
  const source = await store(t);
  const entry = await openFiles(source).put(png, { contentType: "image/png" });
  await openFiles(source).put(png, { contentType: "text/plain" });
  const target = withRules(await store(t), { matchType: true });
  await assert.rejects(syncStores(source, target), { rule: "type" });
  assert.equal(await target.has(entry.hash), false);
});

test("sync detects compressed originals", async (t) => {
  const source = await store(t);
  const entry = await openFiles(source).put(Buffer.concat([png, Buffer.alloc(65536)]), {
    contentType: "text/plain",
    compress: true,
  });
  assert.equal(entry.encoding, "gzip");
  const target = withRules(await store(t), { types });
  await syncStores(source, target);
  assert.deepEqual(await openFiles(target).get(entry.id), entry);
  const gzipOnly = withRules(await store(t), { types: ["application/gzip"] });
  for (const dryRun of [true, false])
    await assert.rejects(syncStores(source, gzipOnly, { dryRun }), { rule: "type" });
});

test("sync bounds planning reads", async (t) => {
  const source = await store(t);
  const files = openFiles(source);
  await files.put(png, { contentType: "image/png" });
  const large = Buffer.concat([png, Buffer.alloc(HEAD_BYTES * 4)]);
  const entry = await files.put(large, { contentType: "text/plain" });
  await files.put(large, { contentType: "image/jpeg" });
  const range = source.getRangeUnverified;
  assert.ok(range);
  const reads: unknown[] = [];
  source.getRangeUnverified = (hash, span, options) => {
    reads.push([hash, span]);
    return range.call(source, hash, span, options);
  };
  source.getStream = source.get = () => assert.fail("unexpected whole read");
  const target = withRules(await store(t), { types });
  const result = await syncStores(source, target, { dryRun: true });
  assert.equal(result.plan.copyEntries.length, 3);
  assert.deepEqual(reads, [[entry.hash, { offset: 0, length: HEAD_BYTES }]]);
});

test("sync dry runs reject contradictions", async (t) => {
  const source = await store(t);
  const entry = await openFiles(source).put(png, { contentType: "text/plain" });
  const target = withRules(withRules(await store(t), { types }), { matchType: true });
  for (const dryRun of [true, false]) {
    await assert.rejects(syncStores(source, target, { dryRun }), {
      rule: "type",
      details: { rule: "type", reason: "mismatch", claimedType: "text/plain", type: "image/png" },
    });
    assert.equal(await target.has(entry.hash), false);
  }
});

test("sync checks matchType on reused blobs", async (t) => {
  for (const rules of [
    { matchType: true },
    { matchType: true, types: ["image/png", "text/plain"] },
  ]) {
    const source = await store(t);
    const target = withRules(await store(t), rules);
    const files = openFiles(source);
    const original = await files.put(png, { contentType: "image/png" });
    await syncStores(source, target);
    const valid = await files.put(png, { contentType: "image/png" });
    const mismatch = await files.put(png, { contentType: "text/plain" });
    await assert.rejects(syncStores(source, target), {
      rule: "type",
      details: { rule: "type", reason: "mismatch", claimedType: "text/plain", type: "image/png" },
    });
    assert.deepEqual(await openFiles(target).get(original.id), original);
    for (const entry of [valid, mismatch])
      await assert.rejects(openFiles(target).get(entry.id), { kind: "not_found" });
  }
});

test("sync limits concurrent planning reads", async (t) => {
  const source = await store(t);
  const target = withRules(await store(t), { types });
  for (const size of [1, 2, 3, 3]) {
    await openFiles(source).put(Buffer.concat([png, Buffer.alloc(size)]), {
      contentType: "text/plain",
    });
  }
  const range = source.getRangeUnverified;
  assert.ok(range);
  let active = 0;
  let peak = 0;
  let reads = 0;
  source.getRangeUnverified = async (hash, span, options) => {
    reads++;
    peak = Math.max(peak, ++active);
    try {
      return await range.call(source, hash, span, options);
    } finally {
      active--;
    }
  };
  for (const concurrency of [1, 2]) {
    peak = reads = 0;
    await syncStores(source, target, { dryRun: true, concurrency });
    assert.equal(reads, 3);
    assert.equal(peak, concurrency);
  }
});

test("sync reports type errors in entry id order when reads finish out of order", async (t) => {
  const source = await store(t);
  const target = withRules(await store(t), { types, matchType: true });
  const entries = [];
  for (const contentType of ["text/plain", "image/jpeg", "image/gif"]) {
    entries.push(
      await openFiles(source).put(Buffer.concat([png, Buffer.from(contentType)]), { contentType }),
    );
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const [first, , last] = entries;
  assert.ok(first && last);
  const range = source.getRangeUnverified;
  assert.ok(range);
  for (const dryRun of [true, false]) {
    const resume = Promise.withResolvers<void>();
    source.getRangeUnverified = async (hash, span, options) => {
      // With two workers the third read starts only after the second has finished.
      if (hash === first.hash) await resume.promise;
      if (hash === last.hash) resume.resolve();
      return range.call(source, hash, span, options);
    };
    await assert.rejects(syncStores(source, target, { dryRun, concurrency: 2 }), {
      rule: "type",
      details: {
        rule: "type",
        reason: "mismatch",
        claimedType: first.contentType,
        type: "image/png",
      },
    });
  }
});
