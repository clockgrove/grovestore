import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { writeZip } from "../src/blob-store-zip.ts";
import { openBlobStore, openFiles } from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function open(t: TestContext) {
  const dir = await tempDir("zip-paths");
  t.after(async () => {
    await cleanup(dir);
  });
  return openFiles(await openBlobStore(pathToFileURL(dir).href));
}

test("round trip literal ZIP paths from stored names and path overrides", async (t) => {
  const source = await open(t);
  const target = await open(t);
  const name = "A: summary.txt";
  const { hash } = await source.put("summary", { name });
  const archive = await new Response(
    source.zip([
      name,
      { name, path: "b:notes" },
      { hash, path: "Z:folder/data" },
      { hash, path: "\uFEFF/x" },
    ]),
  ).blob();
  const entries = await target.unzip(archive);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    [name, "b:notes", "Z:folder/data", "\uFEFF/x"],
  );
  for (const entry of entries)
    assert.equal(await new Response(await target.read(entry)).text(), "summary");
});

test("zip and unzip refuse unsafe paths with the same reason", async (t) => {
  const files = await open(t);
  const name = "source";
  const { hash } = await files.put("x", { name });
  for (const path of [
    "C:/x",
    "d:/x",
    "D:../x",
    "/x",
    "../x",
    "a/../x",
    "a/./x",
    "a\\..\\x",
    "a//x",
    "a\0x",
  ]) {
    const refusal = { kind: "invalid_input", details: { reason: "climbs", path } };
    const archive = await new Response(
      writeZip([{ path, size: 1, open: async () => new Blob(["x"]).stream() }]),
    ).blob();
    await assert.rejects(files.unzip(archive), refusal, path);
    for (const item of [
      { name, path },
      { hash, path },
    ])
      await assert.rejects(new Response(files.zip([item])).blob(), refusal, path);
  }
});

test("zip refuses an override too long to round trip as a file name", async (t) => {
  const files = await open(t);
  const { hash } = await files.put("x");
  const path = "a".repeat(241);
  await assert.rejects(new Response(files.zip([{ hash, path }])).blob(), {
    kind: "invalid_input",
    details: { reason: "too_long", maxPartLength: 240 },
  });
});
