import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { openBlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { originalsOf, recordsOf, type StoreObserver } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { createR2Adapter } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { syncStores } from "../src/blob-store-sync.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";
import { vercelStub } from "./helpers/vercel-stub.ts";

const unavailable = (error: unknown) =>
  error instanceof StoreError && error.kind === "unavailable" && error.details.reason === "cursor";
const credential = async () => ({ kind: "key" as const, id: "test", secret: "test" });
const uri = "s3://bucket/media";

async function collect<T>(items: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

// Change only the wire response. The SDK still parses the XML and sends follow-up requests.
async function s3(edit: (xml: string) => string, observer?: StoreObserver) {
  const stub = createS3Stub("aws");
  stub.pageSize = 2;
  const handle = stub.handle.bind(stub);
  stub.handle = async (request, options) => {
    const answer = await handle(request, options);
    if (request.query?.["list-type"] || request.query?.uploadId) {
      const xml = await text(answer.response.body);
      answer.response.body = Readable.from([Buffer.from(edit(xml))]);
    }
    return answer;
  };
  const adapter = createS3Adapter({ requestHandler: stub });
  const store = await new StoreRegistry({ builtIns: false, observer })
    .registerAdapter(adapter)
    .registerCredentialSource({ name: "keys", resolve: credential })
    .open(uri);
  return { store, stub, adapter };
}

const cut = (xml: string) => xml.replace("<IsTruncated>false", "<IsTruncated>true");

test("incomplete S3 blob, record, original and part pages require a continuation", async () => {
  const { store, adapter } = await s3(cut);
  assert.ok(store.list);
  await assert.rejects(collect(store.list()), unavailable);
  const records = recordsOf(store);
  const originals = originalsOf(store);
  assert.ok(records && originals);
  await assert.rejects(records.list(""), unavailable);
  await assert.rejects(originals.list(""), unavailable);
  const { parts } = await adapter.open(new URL(uri), { credential, fetch });
  assert.ok(parts);
  const hash = "a".repeat(64);
  const id = await parts.begin(hash, 1);
  await assert.rejects(parts.listParts(hash, id), unavailable);
});

test("an empty final S3 token ends the listing after one request", async () => {
  let pages = 0;
  const { store } = await s3((xml) =>
    ++pages === 1
      ? xml.replace(
          "</ListBucketResult>",
          "<NextContinuationToken></NextContinuationToken></ListBucketResult>",
        )
      : xml,
  );
  assert.ok(store.list);
  const hash = await store.put("one");
  assert.deepEqual(await collect(store.list()), [hash]);
  assert.equal(pages, 1);
});

test("valid pagination follows nonempty S3 tokens even without a truncation flag", async () => {
  const { store } = await s3((xml) => xml.replace("<IsTruncated>true</IsTruncated>", ""));
  assert.ok(store.list);
  const hashes = await Promise.all(["a", "b", "c", "d", "e"].map((value) => store.put(value)));
  assert.deepEqual(await collect(store.list()), hashes.sort());
});

const withoutFlag = (xml: string) => xml.replace(/<IsTruncated>(true|false)<\/IsTruncated>/, "");
const names = ["a", "b", "c", "d", "e"];

async function namedFiles(edit = withoutFlag) {
  const { store, stub } = await s3(edit);
  const files = openFiles(store);
  const entries = [];
  for (const name of names) entries.push(await files.put(name, { name }));
  return { store, stub, files, entries };
}

test("S3 records, originals and find follow tokens without IsTruncated", async () => {
  const { store, stub, files } = await namedFiles();
  const records = recordsOf(store);
  const originals = originalsOf(store);
  assert.ok(records && originals);
  const keys = names.map((name) => `input/${name}`);
  for (const key of keys) {
    stub.plant(key, Buffer.from(key));
    await records.put(key, Buffer.from(key));
  }
  const listed = [];
  const imported = [];
  let cursor: string | undefined;
  do {
    const page = await records.list("input/", { cursor });
    listed.push(...page.keys);
    cursor = page.cursor;
  } while (cursor !== undefined);
  do {
    const page = await originals.list("input/", { cursor });
    imported.push(...page.items.map((item) => item.key));
    cursor = page.cursor;
  } while (cursor !== undefined);
  const found = (await collect(files.find({ prefix: "" }))).map((entry) => entry.name);
  assert.deepEqual({ listed, imported, found }, { listed: keys, imported: keys, found: names });
});

test("S3 sweep keeps every live blob without IsTruncated", async () => {
  const { files, stub, store, entries } = await namedFiles();
  assert.deepEqual(await collect(files.sweep({ delete: true, keepWrittenWithinMs: 0 })), []);
  assert.equal(stub.calls("DeleteObject").length, 0);
  for (const entry of entries) assert.ok(await store.has(entry.hash));
});

test("S3 mirror keeps every source entry without IsTruncated", async () => {
  let omit = false;
  const { store, entries } = await namedFiles((xml) => (omit ? withoutFlag(xml) : xml));
  const target = await openBlobStore("memory:");
  await syncStores(store, target);
  omit = true;
  const { plan } = await syncStores(store, target, { mirror: true });
  assert.deepEqual(plan.removeEntries, []);
  for (const entry of entries) assert.deepEqual(await openFiles(target).get(entry.id), entry);
});

test("S3 false ends object listings despite a token", async () => {
  const { store, stub } = await s3((xml) => xml.replace("<IsTruncated>true", "<IsTruncated>false"));
  const records = recordsOf(store);
  const originals = originalsOf(store);
  assert.ok(store.list && records && originals);
  const hashes = [];
  for (const name of names) {
    hashes.push(await store.put(name));
    await records.put(name, Buffer.from(name));
    stub.plant(`input/${name}`, Buffer.from(name));
  }
  assert.deepEqual(await collect(store.list()), hashes.sort().slice(0, 2));
  assert.equal((await records.list("")).cursor, undefined);
  assert.equal((await originals.list("input/")).cursor, undefined);
  assert.equal(stub.calls("ListObjectsV2").length, 3);
});

async function listParts(count: number, edit: (xml: string) => string) {
  const { adapter, stub } = await s3(edit);
  const { parts } = await adapter.open(new URL(uri), { credential, fetch });
  assert.ok(parts);
  const hash = "a".repeat(64);
  const id = await parts.begin(hash, count);
  const upload = stub.uploads.get(id);
  assert.ok(upload);
  const numbers = Array.from({ length: count }, (_, i) => i + 1);
  for (const number of numbers) upload.parts.set(number, Buffer.from("x"));
  const listed = await parts.listParts(hash, id);
  assert.deepEqual(
    listed.map((part) => part.number),
    numbers,
  );
  return stub.calls("ListParts").map((call) => call.query["part-number-marker"]);
}

test("S3 parts follow a marker without IsTruncated", async () => {
  assert.deepEqual(await listParts(1001, withoutFlag), [undefined, "1000"]);
});

const lastMarker = (xml: string) =>
  xml.replace(
    "</ListPartsResult>",
    "<NextPartNumberMarker>2</NextPartNumberMarker></ListPartsResult>",
  );

test("S3 false ends part listings despite a marker", async () => {
  assert.deepEqual(await listParts(2, lastMarker), [undefined]);
});

test("S3 parts stop at an empty page with a repeated marker and no IsTruncated", async () => {
  assert.deepEqual(await listParts(2, (xml) => withoutFlag(lastMarker(xml))), [undefined, "2"]);
});

test("an incomplete later S3 page leaves every sweep candidate intact", async () => {
  const { store, stub } = await s3((xml) =>
    xml.replace("<NextContinuationToken>4:</NextContinuationToken>", ""),
  );
  for (const value of ["a", "b", "c", "d", "e"]) await store.put(value);
  const files = openFiles(store);
  await assert.rejects(collect(files.sweep({ delete: true, keepWrittenWithinMs: 0 })), unavailable);
  assert.equal(stub.calls("DeleteObject").length, 0);
  assert.equal(stub.objects.size, 5);
});

test("an incomplete marker listing prevents expired entry and blob deletions", async () => {
  const { store, stub } = await s3((xml) =>
    xml.includes("<Prefix>media/metadata/hashes/</Prefix>")
      ? xml.replace("<NextContinuationToken>4:</NextContinuationToken>", "<NextContinuationToken/>")
      : xml,
  );
  const files = openFiles(store);
  for (const value of ["a", "b", "c", "d", "e"]) await files.put(value, { expiresAt: new Date(1) });
  const before = [...stub.objects.keys()];
  await assert.rejects(collect(files.sweep({ delete: true, keepWrittenWithinMs: 0 })), unavailable);
  assert.equal(stub.calls("DeleteObject").length, 0);
  assert.deepEqual([...stub.objects.keys()], before);
});

test("valid pagination lets a sweep remove expired entries and unused blobs in order", async () => {
  const { store } = await s3((xml) => xml);
  const files = openFiles(store);
  const entry = await files.put("expired", { expiresAt: new Date(1) });
  const findings = await collect(files.sweep({ delete: true, keepWrittenWithinMs: 0 }));
  assert.deepEqual(
    findings.map(({ kind, deleted }) => [kind, deleted]),
    [
      ["expired", true],
      ["unused", true],
    ],
  );
  assert.equal(await store.has(entry.hash), false);
});

test("an incomplete source record page leaves the mirror target intact", async () => {
  const { store } = await s3(cut);
  const target = await openBlobStore("memory:");
  const files = openFiles(target);
  const entry = await files.put("keep");
  await assert.rejects(
    syncStores(store, target, { mirror: true, allowEmptySource: true }),
    unavailable,
  );
  assert.ok(await target.has(entry.hash));
  assert.equal((await files.get(entry.id)).hash, entry.hash);
});

test("incomplete R2 blob and record pages reject missing and empty cursors", async () => {
  for (const cursor of [undefined, ""]) {
    let calls = 0;
    const adapter = createR2Adapter({
      get: async () => null,
      head: async () => null,
      put: async () => null,
      delete: async () => {},
      list: async () => ({ objects: [], truncated: ++calls === 1, cursor }),
    });
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open("r2://bucket");
    const records = recordsOf(store);
    assert.ok(store.list && records);
    await assert.rejects(collect(store.list()), unavailable);
    calls = 0;
    await assert.rejects(records.list(""), unavailable);
  }
});

test("an incomplete R2 page cannot repeat the incoming cursor", async () => {
  let pages = 0;
  const adapter = createR2Adapter({
    get: async () => null,
    head: async () => null,
    put: async () => null,
    delete: async () => {},
    list: async () => ({ objects: [], truncated: ++pages <= 2, cursor: "same" }),
  });
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(adapter)
    .open("r2://bucket");
  assert.ok(store.list);
  await assert.rejects(collect(store.list()), unavailable);
  assert.equal(pages, 2);
});

test("incomplete Vercel Blob and record pages reject a missing cursor", async (t) => {
  const stub = await vercelStub(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ blobs: [], hasMore: true }));
  const store = await openBlobStore("vercel-blob://abc123/media", {
    credentialSources: [
      { name: "vercel", resolve: async () => ({ kind: "bearer", token: stub.token }) },
    ],
  });
  const records = recordsOf(store);
  assert.ok(store.list && records);
  await assert.rejects(collect(store.list()), unavailable);
  await assert.rejects(records.list(""), unavailable);
});

for (const operation of ["sweep", "mirror"]) {
  test(`an incomplete second S3 identity lookup prevents every ${operation} deletion`, async () => {
    let lookups = 0;
    const { store, stub } = await s3((xml) =>
      /<Prefix>media\/sha256\/[a-f0-9]{64}<\/Prefix>/.test(xml) && ++lookups === 2 ? cut(xml) : xml,
    );
    const files = openFiles(store);
    for (const value of ["one", "two"]) await files.put(value, { expiresAt: new Date(1) });
    const before = [...stub.objects.keys()];
    const source = await openBlobStore("memory:");
    await assert.rejects(
      operation === "sweep"
        ? collect(files.sweep({ delete: true, keepWrittenWithinMs: 0 }))
        : syncStores(source, store, { mirror: true, allowEmptySource: true, concurrency: 1 }),
      unavailable,
    );
    assert.equal(lookups, 2);
    assert.equal(stub.calls("DeleteObject").length, 0);
    assert.deepEqual([...stub.objects.keys()], before);
  });
}

test("valid pagination preserves conditional mirror deletes and their observer events", async () => {
  const events: string[] = [];
  const { store, stub } = await s3(
    (xml) => xml,
    (event) => {
      if (event.operation === "removeIf") events.push(event.phase);
    },
  );
  await store.put("extra");
  const source = await openBlobStore("memory:");
  await syncStores(source, store, { mirror: true, allowEmptySource: true });
  assert.equal(stub.objects.size, 0);
  assert.ok(stub.calls("DeleteObject")[0]?.headers["if-match"]);
  assert.deepEqual(events, ["start", "end"]);
});

test("an incomplete later R2 page prevents sweep deletion", async () => {
  const objects = ["a", "b"].map((letter) => ({
    key: `sha256/${letter.repeat(64)}`,
    version: "1",
    etag: letter,
    uploaded: new Date(1),
    size: 1,
  }));
  const deleted: string[] = [];
  const adapter = createR2Adapter({
    get: async () => null,
    head: async (key) => objects.find((item) => item.key === key) ?? null,
    put: async (key) => ({ ...objects[0]!, key }),
    delete: async (key) => {
      deleted.push(key);
    },
    list: async ({ prefix, cursor } = {}) => {
      if (prefix !== "sha256/") return { objects: [], truncated: false };
      return cursor
        ? { objects: [], truncated: true }
        : { objects, truncated: true, cursor: "next" };
    },
  });
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(adapter)
    .open("r2://bucket");
  await assert.rejects(
    collect(openFiles(store).sweep({ delete: true, keepWrittenWithinMs: 0 })),
    unavailable,
  );
  assert.deepEqual(deleted, []);
});

test("an incomplete later Vercel Blob page prevents sweep deletion", async (t) => {
  const stub = await vercelStub(t);
  stub.knobs.pageSize = 2;
  const store = await openBlobStore("vercel-blob://abc123/media", {
    credentialSources: [
      { name: "vercel", resolve: async () => ({ kind: "bearer", token: stub.token }) },
    ],
  });
  for (const value of ["one", "two", "three"]) await store.put(value);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (...args: Parameters<typeof fetch>) => {
    const response = await fetch(...args);
    if (!String(args[0]).includes("cursor=")) return response;
    return Response.json({ blobs: [], hasMore: true });
  });
  await assert.rejects(
    collect(openFiles(store).sweep({ delete: true, keepWrittenWithinMs: 0 })),
    unavailable,
  );
  assert.equal(stub.stats.deleted, 0);
  assert.equal(stub.held().length, 3);
});

for (const operation of ["sweep", "mirror"]) {
  test(`valid pagination keeps an S3 blob refreshed during ${operation}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { store, stub } = await s3((xml) => xml);
    const files = openFiles(store);
    const original = await files.put("shared", { expiresAt: new Date(1) });
    const refresh = async () => {
      t.mock.timers.tick(2000);
      await files.put("shared");
    };
    if (operation === "sweep") {
      const sweep = files.sweep({ delete: true, keepWrittenWithinMs: 0 })[Symbol.asyncIterator]();
      assert.equal((await sweep.next()).value.kind, "expired");
      await refresh();
      const unused = await sweep.next();
      assert.equal(unused.value.kind, "unused");
      assert.equal(unused.value.deleted, false);
      assert.equal((await sweep.next()).done, true);
    } else {
      const handle = stub.handle.bind(stub);
      stub.handle = async (request, options) => {
        const answer = await handle(request, options);
        if (request.method === "DELETE" && stub.calls("DeleteObject").length === 1) await refresh();
        return answer;
      };
      const source = await openBlobStore("memory:");
      await syncStores(source, store, { mirror: true, allowEmptySource: true, concurrency: 1 });
    }
    assert.equal(await store.has(original.hash), true);
  });
}
