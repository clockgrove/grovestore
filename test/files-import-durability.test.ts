import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter, openFileRoot } from "../src/blob-store-file.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function setup(t: TestContext, onFlush?: () => void) {
  const root = await tempDir("import-flush");
  t.after(() => cleanup(root));
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(root).href);
  const blobs = join(root, "sha256");
  const target = join(blobs, sha256Hex("content"));
  await fsp.writeFile(join(root, "original"), "content");

  const events: string[] = [];
  const { open, rename } = fsp;
  t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const path = String(args[0]);
    if (dirname(path) === blobs && path.endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, "sync", async () => {
        await sync();
        events.push("flush");
        onFlush?.();
      });
    }
    return handle;
  });
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    const path = String(args[1]);
    if (path === target) events.push("rename");
    if (path.startsWith(join(root, "metadata", "names") + sep)) events.push("entry");
  });
  const run = async () => {
    const results = [];
    for await (const result of openFiles(store).importOriginals({ prefix: "" }))
      results.push(result);
    return results;
  };
  return { run, events, blobs, target, root };
}

it("flushes the copied blob before rename and entry publication", async (t) => {
  const { run, events, target } = await setup(t);
  const [result] = await run();
  assert.equal(result?.kind, "imported");
  assert.deepEqual(events, ["flush", "rename", "entry"]);
  assert.equal(await fsp.readFile(target, "utf8"), "content");
});

it("cleans up an interrupted import when the flush fails", async (t) => {
  const { run, events, blobs } = await setup(t, () => {
    throw Object.assign(new Error("flush failed"), { code: "EIO" });
  });
  const [result] = await run();
  assert.equal(result?.kind, "failed");
  assert.deepEqual(events, ["flush"]);
  assert.deepEqual(await fsp.readdir(blobs), []);
});

it("cleans up an interrupted import when aborted during the flush", async (t) => {
  const controller = new AbortController();
  const reason = new Error("stop");
  const { root, events, blobs } = await setup(t, () => controller.abort(reason));
  // The registry rejects immediately on abort. Await the adapter itself to observe cleanup.
  const { originals } = openFileRoot(root);
  assert.ok(originals);
  const [item] = (await originals.list("original", {})).items;
  assert.ok(item);
  await assert.rejects(
    originals.copy(item.key, item.identity, sha256Hex("content"), { signal: controller.signal }),
    reason,
  );
  assert.deepEqual(events, ["flush"]);
  assert.deepEqual(await fsp.readdir(blobs), []);
});
