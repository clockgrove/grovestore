import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { del, list, put } from "@vercel/blob";
import { recordsOf } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { vercelBlobAdapter } from "../src/blob-store-vercel.ts";
import { type BlobStore, type CredentialSource, openBlobStore } from "../src/blob-store.ts";
import { livePrefix, liveSkip } from "./helpers/live.ts";

// A live private Vercel Blob store, named by the read-write token VERCEL_BLOB_TOKEN. The release suite
// sets it; without it every test here skips. Each run writes only under its own prefix and removes it.
const skip = liveSkip(["VERCEL_BLOB_TOKEN"], "a live private Vercel Blob store");
const token = process.env.VERCEL_BLOB_TOKEN?.trim() ?? "";
const prefix = livePrefix();
const uriFor = (sub: string) => `vercel-blob://${token.split("_")[3]}/${prefix}/${sub}`;
const credentialSources: CredentialSource[] = [
  { name: "environment", resolve: async () => ({ kind: "bearer", token }) },
];
const open = (sub: string): Promise<BlobStore> =>
  openBlobStore(uriFor(sub), { adapters: [vercelBlobAdapter], credentialSources });

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

async function namesUnderPrefix(): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix: `${prefix}/`, cursor, token });
    for (const blob of page.blobs) names.push(blob.pathname);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor !== undefined);
  return names;
}

after(async () => {
  if (skip) return;
  const names = await namesUnderPrefix();
  for (let i = 0; i < names.length; i += 100) await del(names.slice(i, i + 100), { token });
  assert.deepEqual(await namesUnderPrefix(), [], `blobs left under ${prefix}/ after cleanup`);
});

test("the store suite passes the vercel-blob adapter against a live store", { skip }, async () => {
  const report = await runStoreSuite({
    adapter: vercelBlobAdapter,
    uri: uriFor("suite"),
    credentialSources,
    place: async (hash, bytes) => {
      await put(`${prefix}/suite/sha256/${hash}`, new Blob([bytes as Uint8Array<ArrayBuffer>]), {
        access: "private",
        allowOverwrite: true,
        token,
      });
    },
  });
  assert.equal(report.passed, true, JSON.stringify(report.checks, null, 1));
});

test("a live Vercel Blob store lists records in byte order, also when some go between pages", {
  skip,
}, async () => {
  const records = recordsOf(await open("order"));
  assert.ok(records);
  // Every character a key can hold, alone and beside its neighbours, where a locale's order differs.
  const marks = [..."-./0159@_abmyz~"].filter((mark) => mark !== "/");
  const made = marks.flatMap((mark) => [
    `names/a${mark}a`,
    `names/a${mark}/@/b`,
    `names/a${mark}${mark}`,
  ]);
  const keys = [...new Set(made)].filter((key) => !key.includes("/./")).sort();
  await Promise.all(keys.map((key) => records.put(key, new Uint8Array([1]))));

  const page = async (limit: number, each: (listed: string[]) => Promise<unknown>) => {
    const listed: string[] = [];
    let cursor: string | undefined;
    do {
      const next = await records.list("names/", { limit, cursor });
      listed.push(...next.keys);
      await each(next.keys);
      cursor = next.cursor;
    } while (cursor !== undefined);
    return listed;
  };
  assert.deepEqual(await page(1000, async () => {}), keys);
  assert.deepEqual(await page(4, async () => {}), keys);
  const middle = keys[20] as string;
  assert.deepEqual((await records.list("names/", { after: middle })).keys, keys.slice(21));
  // A cursor that counted positions would skip keys here.
  const removing = await page(4, (listed) => Promise.all(listed.map((key) => records.remove(key))));
  assert.deepEqual(removing, keys);
  assert.deepEqual((await records.list("names/")).keys, []);
});

test("a live Vercel Blob store shows each record write and removal at once", { skip }, async () => {
  const records = recordsOf(await open("fresh"));
  assert.ok(records);
  for (let i = 0; i < 20; i++) {
    const key = `names/fresh${i}/@/x`;
    assert.equal(await records.get(key), undefined);
    await records.put(key, new Uint8Array([1]));
    assert.deepEqual(await records.get(key), new Uint8Array([1]), "a read after the write");
    assert.deepEqual(
      (await records.list(`names/fresh${i}/`)).keys,
      [key],
      "a list after the write",
    );
    await records.put(key, new Uint8Array([2]));
    assert.deepEqual(await records.get(key), new Uint8Array([2]), "a read after a rewrite");
    await records.remove(key);
    assert.equal(await records.get(key), undefined, "a read after the removal");
    assert.deepEqual((await records.list(`names/fresh${i}/`)).keys, [], "a list after the removal");
  }
  await records.put("names/empty/@/x", new Uint8Array());
  assert.deepEqual(await records.get("names/empty/@/x"), new Uint8Array());
});

test("named files are found, swept and erased on a live Vercel Blob store", { skip }, async () => {
  const store = await open("files");
  const files = openFiles(store);
  const saves = [];
  for (let i = 0; i < 3; i++)
    saves.unshift(await files.put(`save ${i}`, { name: "Docs/Ré port.md" }));
  assert.deepEqual(
    (await all(files.byName("Docs/Ré port.md"))).map((entry) => entry.id),
    saves.map((entry) => entry.id),
  );
  const newest = await files.latest("Docs/Ré port.md");
  assert.equal(newest?.id, saves[0]?.id);
  assert.equal(await new Response(await files.read(saves[0]?.id as string)).text(), "save 2");
  assert.equal((await all(files.find({ pattern: "Docs/*.md" }))).length, 3);

  const loose = await store.put(randomBytes(64));
  const swept = await all(files.sweep());
  assert.deepEqual(swept, [], "nothing this new is reported");
  assert.equal(await store.has(loose), true);

  const first = await files.put("shared bytes", { name: "shared/a" });
  const second = await files.put("shared bytes", { name: "shared/b" });
  const erase = (id: string) => files.erase(id, { keepWrittenWithinMs: 0 });
  assert.deepEqual(await erase(first.id), { removed: true, fileDeleted: false });
  assert.deepEqual(await erase(second.id), { removed: true, fileDeleted: true });
  assert.equal(await store.has(first.hash), false);
  await assert.rejects(store.get(first.hash), { kind: "not_found" });
  await assert.rejects(files.get(second.id), { kind: "not_found" });

  const long = "n".repeat(200);
  const room = 950 - 109 - `${prefix}/files/metadata/`.length;
  const name = `${long}/${long}/${long}/${long}`.slice(0, room);
  assert.equal((await files.get((await files.put("long", { name })).id)).name, name);
  assert.equal(await files.removeName("Docs/Ré port.md"), 3);
  assert.equal(await files.latest("Docs/Ré port.md"), undefined);
});
