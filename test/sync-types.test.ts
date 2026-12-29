import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import {
  openBlobStore,
  openFiles,
  RuleError,
  StoreError,
  syncStores,
  withRules,
} from "../src/core.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { spyOn } from "./helpers/spy-adapter.ts";

async function fileStore(t: TestContext, adapter = fileAdapter) {
  const dir = await tempDir("sync-types");
  t.after(() => cleanup(dir));
  return openBlobStore(pathToFileURL(dir).href, { adapters: [adapter] });
}

const csv = "text/csv";
const plain = "text/plain";
const body = "a,b\n1,2\n";

test("sync copies CSV between stores with the same type rule", async (t) => {
  const source = withRules(await fileStore(t), { types: [csv] });
  const target = withRules(await fileStore(t), { types: [csv] });
  const entry = await openFiles(source).put(body, { name: "a.csv", contentType: csv });
  await syncStores(source, target);
  assert.equal((await openFiles(target).get(entry.id)).contentType, csv);
  assert.equal(new TextDecoder().decode(await target.get(entry.hash)), body);
});

test("sync passes the recorded claimedType unchanged to checks", async (t) => {
  const source = await fileStore(t);
  const contentType = "Text/Plain; charset=utf-8";
  await openFiles(source).put(body, { contentType });
  const seen: (string | undefined)[] = [];
  const target = withRules(await fileStore(t), {
    checks: [
      (file) => {
        seen.push(file.claimedType);
      },
    ],
  });
  await syncStores(source, target);
  assert.deepEqual(seen, [contentType]);
});

test("sync type preflight refuses even a second declaration before any copy", async (t) => {
  const source = await fileStore(t);
  const files = openFiles(source);
  const first = await files.put("other", { contentType: csv });
  const allowed = await files.put(body, { contentType: csv });
  const refused = await files.put(body, { contentType: plain });
  const target = withRules(await fileStore(t), { types: [csv] });
  await assert.rejects(syncStores(source, target), (error) => {
    assert.ok(error instanceof RuleError);
    assert.equal(error.rule, "type");
    assert.equal(error.details?.claimedType, plain);
    return true;
  });
  for (const entry of [first, allowed, refused]) {
    assert.equal(await target.has(entry.hash), false);
  }
});

test("sync type preflight checks new entries even for present bytes and skips existing entries", async (t) => {
  const source = await fileStore(t);
  await openFiles(source).put(body, { contentType: plain });
  const base = await fileStore(t);
  await syncStores(source, base);
  const target = withRules(base, { types: [csv] });
  assert.deepEqual((await syncStores(source, target)).plan.copyEntries, []);
  await openFiles(source).put(body, { contentType: plain });
  await assert.rejects(syncStores(source, target, { dryRun: true }), { rule: "type" });
  await assert.rejects(syncStores(source, target), { rule: "type" });
});

test("sync writes shared bytes once when only the second claim passes", async (t) => {
  const source = await fileStore(t);
  const files = openFiles(source);
  const entries = [
    await files.put(body, { contentType: csv }),
    await files.put(body, { contentType: plain }),
  ];
  entries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const { adapter, spy } = spyOn(fileAdapter);
  const target = withRules(withRules(await fileStore(t, adapter), { types: [csv, plain] }), {
    checks: [(file) => file.claimedType === entries.at(-1)?.contentType],
  });
  await syncStores(source, target);
  assert.equal(spy.calls.filter((call) => call === "putStream").length, 1);
  for (const entry of entries) assert.deepEqual(await openFiles(target).get(entry.id), entry);
});

test("one shared claim must satisfy every layer of rules", async (t) => {
  const source = await fileStore(t);
  const files = openFiles(source);
  const entry = await files.put(body, { contentType: csv });
  await files.put(body, { contentType: plain });
  const seen: (string | undefined)[] = [];
  const inner = withRules(await fileStore(t), {
    types: [csv, plain],
    checks: [
      (file) => {
        seen.push(file.claimedType);
        return file.claimedType === csv;
      },
    ],
  });
  const target = withRules(inner, { checks: [(file) => file.claimedType === plain] });
  await assert.rejects(syncStores(source, target), { rule: "check" });
  assert.deepEqual(seen.sort(), [csv, plain]);
  assert.equal(await target.has(entry.hash), false);
});

test("sync checks compressed CSV against the original and stores the gzip", async (t) => {
  const source = withRules(await fileStore(t), { types: [csv] });
  const text = body.repeat(1000);
  const entry = await openFiles(source).put(text, { contentType: csv, compress: true });
  assert.equal(entry.encoding, "gzip");
  const seen: string[] = [];
  const target = withRules(await fileStore(t), {
    types: [csv],
    checks: [
      async (file) => {
        assert.equal(file.claimedType, csv);
        assert.equal(file.hash, entry.originalHash);
        assert.equal(file.size, entry.originalSize);
        seen.push(await new Response(file.stream()).text());
      },
    ],
  });
  await syncStores(source, target);
  assert.deepEqual(seen, [text]);
  assert.deepEqual(await openFiles(target).get(entry.id), entry);
  assert.deepEqual(await target.get(entry.hash), await source.get(entry.hash));
});

test("sync preserves compressed files under matchType", async (t) => {
  const source = withRules(await fileStore(t), { matchType: true });
  const target = withRules(await fileStore(t), { matchType: true });
  const entry = await openFiles(source).put(body.repeat(100), { contentType: csv, compress: true });
  assert.equal(entry.encoding, "gzip");
  await syncStores(source, target);
  assert.deepEqual(await openFiles(target).get(entry.id), entry);
});

test("sync tries another shared claim after a thrown refusal", async (t) => {
  const source = await fileStore(t);
  const files = openFiles(source);
  const entries = [
    await files.put(body, { contentType: csv }),
    await files.put(body, { contentType: plain }),
  ];
  entries.sort((a, b) => (a.id < b.id ? -1 : 1));
  const refusal = new StoreError("invalid_input", "Refused declaration");
  const { adapter, spy } = spyOn(fileAdapter);
  const target = withRules(await fileStore(t, adapter), {
    types: [csv, plain],
    checks: [
      (file) => {
        if (file.claimedType !== entries.at(-1)?.contentType) throw refusal;
      },
    ],
  });
  await syncStores(source, target);
  assert.equal(spy.calls.filter((call) => call === "putStream").length, 1);
  for (const entry of entries) assert.deepEqual(await openFiles(target).get(entry.id), entry);

  const other = withRules(await fileStore(t), {
    checks: [
      () => {
        throw refusal;
      },
    ],
  });
  await assert.rejects(syncStores(source, other), (error) => error === refusal);
});

test("sync forwards named blobs directly through rules that need no content", async (t) => {
  const source = await fileStore(t);
  const entry = await openFiles(source).put(body, { name: "a.csv", contentType: csv });
  const base = await fileStore(t);
  const direct = t.mock.method(base, "putStream");
  const target = withRules(withRules(base, { names: /\.csv$/, maxSize: body.length }), {
    forceDownload: true,
    maxLinkLifeS: 60,
  });
  await syncStores(source, target);
  assert.equal(direct.mock.callCount(), 1);
  assert.deepEqual(await openFiles(target).get(entry.id), entry);
});

test("sync applies maxSize to the stored gzip across stacked content rules", async (t) => {
  const source = await fileStore(t);
  const text = body.repeat(1000);
  const entry = await openFiles(source).put(text, { contentType: csv, compress: true });
  assert.equal(entry.encoding, "gzip");
  const size = (await source.get(entry.hash)).length;
  assert.ok(size < text.length);
  const seen: number[] = [];
  const target = withRules(withRules(await fileStore(t), { maxSize: size }), {
    types: [csv],
    checks: [
      (file) => {
        seen.push(file.size);
      },
    ],
  });
  await syncStores(source, target);
  assert.deepEqual(seen, [text.length]);
  assert.deepEqual(await target.get(entry.hash), await source.get(entry.hash));
  const small = withRules(withRules(await fileStore(t), { maxSize: size - 1 }), { types: [csv] });
  await assert.rejects(syncStores(source, small), { rule: "size" });
  assert.equal(await small.has(entry.hash), false);
});

test("sync preserves a scanner outage when a later claim is refused", async (t) => {
  const source = await fileStore(t);
  const files = openFiles(source);
  const entry = await files.put(body, { contentType: csv });
  await files.put(body, { contentType: plain });
  const outage = new StoreError("unavailable", "Scanner down");
  let attempts = 0;
  const target = withRules(await fileStore(t), {
    checks: [
      () => {
        if (++attempts === 1) throw outage;
        return false;
      },
    ],
  });
  await assert.rejects(syncStores(source, target), (error) => error === outage);
  assert.equal(attempts, 2);
  assert.equal(await target.has(entry.hash), false);
});
