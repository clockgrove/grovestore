import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { writeZip } from "../src/blob-store-zip.ts";
import {
  getFiles,
  hasMany,
  openBlobStore,
  openFiles,
  putFiles,
  removeMany,
  runMany,
} from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("ZIP and bulk calls reject a single name, undefined and a plain object as file lists", async (t) => {
  const dir = await tempDir("file-lists");
  t.after(() => cleanup(dir));
  const store = await openBlobStore(pathToFileURL(dir).href);
  const files = openFiles(store);
  const refusal = { kind: "invalid_input", message: /list/ };
  for (const value of ["report.pdf", undefined, {}]) {
    const input = value as never;
    assert.throws(() => files.zip(input), refusal);
    await assert.rejects(new Response(writeZip(input)).arrayBuffer(), refusal);
    await assert.rejects(putFiles(store, input).next(), refusal);
    await assert.rejects(getFiles(store, input).next(), refusal);
    await assert.rejects(hasMany(store, input).next(), refusal);
    await assert.rejects(removeMany(store, input).next(), refusal);
    await assert.rejects(runMany(input, async () => {}).next(), refusal);
  }
});
