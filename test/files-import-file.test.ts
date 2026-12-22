import assert from "node:assert/strict";
import { mkdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { originalsOf } from "../src/blob-store-core.ts";
import { StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function setup() {
  const dir = await tempDir("files-import-file-");
  dirs.push(dir);
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
  await store.put(new TextEncoder().encode("held blob"));
  const originals = originalsOf(store);
  assert.ok(originals);
  return { dir, store, originals };
}

const keysOf = (items: { key: string }[]) => items.map((item) => item.key);

async function plant(dir: string) {
  await mkdir(join(dir, "photos", "2024"), { recursive: true });
  await mkdir(join(dir, "docs"), { recursive: true });
  await writeFile(join(dir, "photos", "2024", "b.txt"), "bee");
  await writeFile(join(dir, "photos", "a.txt"), "ay");
  await writeFile(join(dir, "photos", "a"), "plain");
  await writeFile(join(dir, "docs", "c.md"), "sea");
  await writeFile(join(dir, "top"), "top");
  await writeFile(join(dir, "photos", "a.txt~"), "tilde");
}

describe("file originals", () => {
  it("lists files in key order, without the store's own areas", async () => {
    const { dir, originals } = await setup();
    await plant(dir);
    await writeFile(join(dir, "metadata-not"), "x");
    await symlink(join(dir, "top"), join(dir, "link"));
    const page = await originals.list("");
    assert.deepEqual(keysOf(page.items), [
      "docs/c.md",
      "metadata-not",
      "photos/2024/b.txt",
      "photos/a",
      "photos/a.txt",
      "photos/a.txt~",
      "top",
    ]);
    assert.equal(page.cursor, undefined);
    assert.equal(page.items[0]?.size, 3);
    assert.ok(page.items[0]?.identity.etag);
  });

  it("filters by prefix", async () => {
    const { dir, originals } = await setup();
    await plant(dir);
    assert.deepEqual(keysOf((await originals.list("photos/")).items), [
      "photos/2024/b.txt",
      "photos/a",
      "photos/a.txt",
      "photos/a.txt~",
    ]);
    assert.deepEqual(keysOf((await originals.list("photos/a.")).items), [
      "photos/a.txt",
      "photos/a.txt~",
    ]);
    assert.deepEqual((await originals.list("nothing/")).items, []);
    assert.deepEqual((await originals.list("sha256/")).items, []);
  });

  it("rejects an unusable prefix", async () => {
    const { originals } = await setup();
    const prefixes = ["/etc", "a/../b", ".."];
    if (process.platform === "win32") prefixes.push("a\\b", "a\\..\\b");
    for (const prefix of prefixes) {
      await assert.rejects(originals.list(prefix), { kind: "invalid_input" });
    }
  });

  it("pages by cursor", async () => {
    const { dir, originals } = await setup();
    await mkdir(join(dir, "many", "sub"), { recursive: true });
    const names: string[] = [];
    for (let i = 0; i < 1005; i++) {
      const name = i % 2 ? `many/f${String(i).padStart(4, "0")}` : `many/sub/f${i}`;
      names.push(name);
      await writeFile(join(dir, name), "x");
    }
    const first = await originals.list("many/");
    assert.equal(first.items.length, 1000);
    assert.ok(first.cursor);
    const second = await originals.list("many/", { cursor: first.cursor });
    assert.equal(second.items.length, 5);
    assert.equal(second.cursor, undefined);
    const all = [...keysOf(first.items), ...keysOf(second.items)];
    assert.deepEqual(all, [...names].sort());
  });

  it("reads bytes with identity and size, and fails not_found", async () => {
    const { dir, originals } = await setup();
    await plant(dir);
    const read = await originals.read("photos/a.txt");
    assert.equal(await new Response(read.stream).text(), "ay");
    assert.equal(read.size, 2);
    const listed = (await originals.list("photos/a.txt")).items[0];
    assert.deepEqual(read.identity, listed?.identity);
    await assert.rejects(originals.read("photos/missing"), { kind: "not_found" });
  });

  it("copies the bytes under the hash and leaves the original", async () => {
    const { dir, store, originals } = await setup();
    await plant(dir);
    const item = (await originals.list("docs/")).items[0];
    assert.ok(item);
    const hash = sha256Hex(new TextEncoder().encode("sea"));
    assert.equal(await originals.copy(item.key, item.identity, hash), "copied");
    assert.equal(new TextDecoder().decode(await store.get(hash)), "sea");
    assert.equal(await readFile(join(dir, "docs", "c.md"), "utf8"), "sea");
    assert.equal(await originals.copy(item.key, item.identity, hash), "copied");
  });

  it("reports a changed or vanished original and writes nothing", async () => {
    const { dir, store, originals } = await setup();
    await plant(dir);
    const item = (await originals.list("docs/")).items[0];
    assert.ok(item);
    const hash = sha256Hex(new TextEncoder().encode("sea"));
    await writeFile(join(dir, "docs", "c.md"), "longer text");
    await utimes(join(dir, "docs", "c.md"), new Date(), new Date(Date.now() + 5000));
    assert.equal(await originals.copy(item.key, item.identity, hash), "changed");
    assert.equal(await store.has(hash), false);
    assert.equal(await originals.copy("docs/gone", item.identity, hash), "changed");
    assert.equal(await store.has(hash), false);
  });
});
