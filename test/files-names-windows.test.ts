import assert from "node:assert/strict";
import { cp, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { listingPrefixes } from "../src/blob-store-files-names.ts";
import { openBlobStore, openFiles } from "../src/core.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const NAMES = [
  "a",
  "a.",
  "a..",
  "A",
  "con",
  "nul",
  "con.txt",
  "CON",
  "aux/x",
  "lpt1",
  "com9.log",
  "dir/a.",
  "x/con",
];
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/;

const open = async (root: string) =>
  openFiles(await openBlobStore(pathToFileURL(root).href, { adapters: [fileAdapter] }));

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    out.push(entry.name);
    if (entry.isDirectory()) out.push(...(await walk(join(dir, entry.name))));
  }
  return out;
}

async function siblings(dir: string): Promise<string[][]> {
  const here = (await readdir(dir, { withFileTypes: true })).map((e) => e);
  const groups = [here.map((e) => e.name)];
  for (const e of here) if (e.isDirectory()) groups.push(...(await siblings(join(dir, e.name))));
  return groups;
}

test("names Windows treats as equal or reserved stay apart on disk", async (t) => {
  const root = await tempDir("files-windows");
  t.after(() => cleanup(root));
  const files = await open(root);
  const ids = new Map<string, string>();
  for (const name of NAMES)
    ids.set(name, (await files.put(new TextEncoder().encode(name), { name })).id);

  for (const name of await walk(join(root, "metadata"))) {
    assert.ok(!/[. ]$/.test(name), `${name} ends in a dot or space`);
    assert.ok(!DEVICE.test(name.split(".")[0]?.toLowerCase() ?? ""), `${name} is reserved`);
  }
  for (const group of await siblings(join(root, "metadata"))) {
    const folded = group.map((n) => n.toLowerCase().replace(/[. ]+$/, ""));
    assert.equal(new Set(folded).size, folded.length, group.join(", "));
  }
  for (const name of NAMES) assert.equal((await files.latest(name))?.id, ids.get(name), name);
});

test("encoded keys are fixed and a copied store folder reads back", async (t) => {
  const root = await tempDir("files-windows-a");
  const copy = await tempDir("files-windows-b");
  t.after(() => Promise.all([cleanup(root), cleanup(copy)]));
  const files = await open(root);
  for (const name of NAMES) await files.put(new TextEncoder().encode(name), { name });
  const keys = await walk(join(root, "metadata", "names"));
  for (const expected of [
    "a~2e",
    "a.~2e",
    "~63on",
    "~6eul",
    "~63on.txt",
    "~63om9.log",
    "~61ux",
    "~6cpt1",
  ])
    assert.ok(keys.includes(expected), expected);
  await cp(root, copy, { recursive: true });
  const other = await open(copy);
  for (const name of NAMES) {
    const entry = await other.latest(name);
    assert.equal(entry?.name, name);
  }
});

test("a prefix that could begin a device name lists only its two encoded prefixes", async () => {
  assert.deepEqual(listingPrefixes("logs/a"), ["logs/a", "logs/~61"]);
  assert.deepEqual(listingPrefixes("logs/con"), ["logs/con", "logs/~63on"]);
  assert.deepEqual(listingPrefixes("logs/con.t"), ["logs/~63on.t"]);
  assert.deepEqual(listingPrefixes("logs/b"), ["logs/b"]);
  assert.deepEqual(listingPrefixes("logs/"), ["logs/"]);
  assert.deepEqual(listingPrefixes("logs/b.."), ["logs/b"]);

  const files = openFiles(await openBlobStore("memory:"));
  for (const name of ["logs/aux", "logs/aux.txt", "logs/a1", "logs/a.", "logs/b", "logs/~a"])
    await files.put(name, { name });
  const names = async (query: { prefix: string } | { pattern: string }) => {
    const out: string[] = [];
    for await (const entry of files.find(query)) out.push(String(entry.name));
    return out.sort();
  };
  const expected = ["logs/a.", "logs/a1", "logs/aux", "logs/aux.txt"];
  assert.deepEqual(await names({ prefix: "logs/a" }), expected);
  assert.deepEqual(await names({ pattern: "logs/a*" }), expected);
  assert.deepEqual(await names({ prefix: "logs/aux." }), ["logs/aux.txt"]);
});

test("a prefix with a long run of dots is trimmed in linear time", { timeout: 2000 }, () => {
  const started = performance.now();
  assert.deepEqual(listingPrefixes(`logs/${".".repeat(200_000)}x`), [
    `logs/~2e${".".repeat(199_999)}x`,
  ]);
  assert.ok(performance.now() - started < 1000);
});
