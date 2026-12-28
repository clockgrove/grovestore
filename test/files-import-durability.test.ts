import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter, openFileRoot } from "../src/blob-store-file.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function setup(
  t: TestContext,
  onFlush?: () => void,
  onRename?: (path: string, done: boolean) => void,
  failFolder?: string,
) {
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
    if (
      failFolder &&
      (path === blobs ? failFolder === "sha256" : path.includes(join("metadata", failFolder) + sep))
    ) {
      failFolder = undefined;
      t.mock.method(handle, "sync", async () => {
        throw Object.assign(new Error("folder sync failed"), { code: "EIO" });
      });
    }
    return handle;
  });
  t.mock.method(fsp, "rename", async (...args: Parameters<typeof rename>) => {
    const path = String(args[1]);
    onRename?.(path, false);
    await rename(...args);
    onRename?.(path, true);
    if (path === target) events.push("rename");
    if (path.startsWith(join(root, "metadata", "names") + sep)) events.push("entry");
  });
  const run = async (signal?: AbortSignal) => {
    const results = [];
    for await (const result of openFiles(store).importOriginals({ prefix: "", signal }))
      results.push(result);
    return results;
  };
  return { run, events, blobs, target, root, store };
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
  // Exercise the adapter directly, including callers without an entry to write.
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

it("imports a read-only original on Windows without changing its permissions", async (t) => {
  const { root, target, run, events } = await setup(t);
  const path = join(root, "original");
  await fsp.chmod(path, 0o444);
  const mode = (await fsp.stat(path)).mode;
  if (process.platform !== "win32") t.mock.property(process, "platform", "win32");
  try {
    const [result] = await run();
    assert.equal(result?.kind, "imported");
    assert.deepEqual(events, ["flush", "rename", "entry"]);
    assert.equal((await fsp.stat(path)).mode, mode);
    assert.equal(await fsp.readFile(target, "utf8"), "content");
  } finally {
    await fsp.chmod(path, 0o600);
  }
});

for (const folder of ["hashes", "imports", "names"]) {
  it(`rolls back an interrupted import when the ${folder} rename fails`, async (t) => {
    const { run, blobs, events } = await setup(t, undefined, (path, done) => {
      if (!done && path.includes(join("metadata", folder) + sep))
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    const [result] = await run();
    assert.equal(result?.kind, "failed");
    assert.deepEqual(events, ["flush", "rename"]);
    assert.deepEqual(await fsp.readdir(blobs), []);
  });
}

for (const folder of ["sha256", "names"]) {
  it(`rolls back an interrupted import aborted after the ${folder} rename`, async (t) => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const { run, blobs, store } = await setup(t, undefined, (path, done) => {
      if (done && path.includes(sep + folder + sep)) controller.abort(reason);
    });
    await assert.rejects(run(controller.signal), reason);
    assert.deepEqual(await fsp.readdir(blobs), []);
    assert.equal(await openFiles(store).latest("original"), undefined);
  });
}

it("preserves a previously stored hash when recording an import fails", async (t) => {
  const { run, store, target } = await setup(t, undefined, (path, done) => {
    if (!done && path.includes(join("metadata", "names") + sep))
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  await store.put(new TextEncoder().encode("content"));
  const [result] = await run();
  assert.equal(result?.kind, "failed");
  assert.equal(await fsp.readFile(target, "utf8"), "content");
});

it("keeps a concurrent put of the same bytes when the import rolls back", async (t) => {
  let put: Promise<string> | undefined;
  const { run, store, target } = await setup(t, undefined, (path, done) => {
    if (done && path === target && !put) put = store.put(new TextEncoder().encode("content"));
    if (!done && path.includes(join("metadata", "names") + sep))
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  const [result] = await run();
  assert.equal(result?.kind, "failed");
  assert.equal(await put, sha256Hex("content"));
  assert.equal(await fsp.readFile(target, "utf8"), "content");
});

it("recovers an abandoned publication claim for the same hash", async (t) => {
  const { run, blobs } = await setup(t);
  const hash = sha256Hex("content");
  const owner = join(blobs, `.${hash}.lock`, randomUUID());
  await fsp.mkdir(owner, { recursive: true });
  await fsp.utimes(owner, new Date(0), new Date(0));
  const [result] = await run();
  assert.equal(result?.kind, "imported");
  assert.deepEqual(await fsp.readdir(blobs), [hash]);
});

for (const folder of ["sha256", "names"]) {
  it(`rolls back an interrupted import when syncing the ${folder} folder fails`, {
    skip: process.platform === "win32",
  }, async (t) => {
    const { run, blobs, store, events } = await setup(t, undefined, undefined, folder);
    const [result] = await run();
    assert.equal(result?.kind, "failed");
    assert.deepEqual(
      events,
      folder === "names" ? ["flush", "rename", "entry"] : ["flush", "rename"],
    );
    assert.deepEqual(await fsp.readdir(blobs), []);
    assert.equal(await openFiles(store).latest("original"), undefined);
  });
}
