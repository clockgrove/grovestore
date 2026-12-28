import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, openFiles } from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const body = "whole content";
const hash = sha256Hex(body);

async function setup(t: TestContext, interrupt?: (step: string) => void) {
  const dir = await tempDir("publication");
  t.after(() => cleanup(dir));
  const store = await openBlobStore(pathToFileURL(dir).href);
  const files = openFiles(store);
  await fsp.writeFile(join(dir, "original"), body);
  const steps: string[] = [];
  function record(step: string) {
    steps.push(step);
    interrupt?.(step);
  }

  const { open, rename } = fsp;
  let flushed: string | undefined;
  t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const path = String(args[0]);
    if (path.startsWith(join(dir, "sha256", `.${hash}.`))) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, "sync", async () => {
        await sync();
        flushed = path;
        record("flush");
      });
    }
    return handle;
  });
  t.mock.method(fsp, "rename", async (from: string, to: string) => {
    await rename(from, to);
    if (to === join(dir, "sha256", hash)) record(from === flushed ? "rename" : "unflushed rename");
    if (to.startsWith(join(dir, "metadata", "names"))) record("entry");
  });
  async function run(signal?: AbortSignal) {
    const kinds = [];
    for await (const result of files.importOriginals({ prefix: "", signal }))
      kinds.push(result.kind);
    return kinds;
  }
  return { dir, store, files, run, steps };
}

test("import flushes the copied file before rename and entry", async (t) => {
  const { run, steps } = await setup(t);
  assert.deepEqual(await run(), ["imported"]);
  assert.deepEqual(steps, ["flush", "rename", "entry"]);
});

test("Windows imports a read-only original without changing it", async (t) => {
  const { dir, run, steps } = await setup(t);
  const original = join(dir, "original");
  await fsp.chmod(original, 0o444);
  const { mode } = await fsp.stat(original);
  t.mock.property(process, "platform", "win32");

  assert.deepEqual(await run(), ["imported"]);
  assert.deepEqual(steps, ["flush", "rename", "entry"]);
  assert.equal((await fsp.stat(original)).mode, mode);
  assert.equal(await fsp.readFile(original, "utf8"), body);
  assert.equal(await fsp.readFile(join(dir, "sha256", hash), "utf8"), body);
});

for (const method of ["put", "putStream"]) {
  test(`${method} flushes the blob before rename`, async (t) => {
    const { store, steps } = await setup(t);
    if (method === "put") await store.put(body);
    else await store.putStream(hash, new Blob([body]).stream(), { size: body.length });
    assert.deepEqual(steps, ["flush", "rename"]);
  });
}

for (const mode of ["abort", "flush failure", "after rename"]) {
  test(`import interruption at ${mode}`, async (t) => {
    const controller = new AbortController();
    const renamed = mode === "after rename";
    const { run, steps, store, files } = await setup(t, (step) => {
      if (step !== (renamed ? "rename" : "flush")) return;
      if (mode === "abort") controller.abort();
      else throw Object.assign(new Error("disk error"), { code: "EIO" });
    });
    if (mode === "abort") await assert.rejects(run(controller.signal), { name: "AbortError" });
    else assert.deepEqual(await run(), ["failed"]);
    assert.deepEqual(steps, renamed ? ["flush", "rename"] : ["flush"]);
    assert.equal(await store.has(hash), renamed);
    if (renamed) {
      const findings = [];
      for await (const item of files.sweep({ keepWrittenWithinMs: 0, delete: true }))
        findings.push(item.kind);
      assert.deepEqual(findings, ["unused"]);
      assert.equal(await store.has(hash), false);
    }
  });
}
