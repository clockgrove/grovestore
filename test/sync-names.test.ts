import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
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

async function fileStore(t: TestContext, depth = 0) {
  const root = await realpath(await tempDir("sync-names"));
  t.after(() => cleanup(root));
  let dir = root;
  while (Buffer.byteLength(dir) < depth) dir = join(dir, "d".repeat(160));
  return openBlobStore(pathToFileURL(dir).href, { adapters: [fileAdapter] });
}

test("sync reports the same name rules error as put and leaves the entry out", async (t) => {
  const source = await fileStore(t);
  const target = withRules(await fileStore(t), { names: /^public\// });
  const name = "secret/b.txt";
  await openFiles(source).put("private", { name });
  const expected = await openFiles(target)
    .put("private", { name })
    .catch((error: unknown) => error);
  assert.ok(expected instanceof RuleError);
  assert.equal(expected.rule, "name");
  await assert.rejects(syncStores(source, target), expected);
  assert.equal(await openFiles(target).latest(name), undefined);
});

test("sync enforces the target path limit before copying the blob", {
  skip: process.platform === "win32",
}, async (t) => {
  const source = await fileStore(t);
  const pathLimit = process.platform === "darwin" ? 1023 : 4095;
  const target = await fileStore(t, pathLimit - 600);
  const name = ("a".repeat(199) + "/").repeat(3) + "b";
  const entry = await openFiles(source).put("long", { name });
  await assert.rejects(syncStores(source, target), (error: unknown) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, "invalid_input");
    assert.equal(error.details?.reason, "too_long");
    return true;
  });
  assert.equal(await target.has(entry.hash), false);
});
