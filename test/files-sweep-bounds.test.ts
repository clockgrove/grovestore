import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, openFiles } from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const early = "0".repeat(64);
const range = { from: "c", after: early };

async function fixture(t: TestContext) {
  const dir = await tempDir("sweep-bounds");
  t.after(() => cleanup(dir));
  const files = openFiles(await openBlobStore(pathToFileURL(dir).href));
  const put = (name: string) => files.put(Buffer.from(name), { name, expiresAt: new Date(0) });
  const abc = await put("abc");
  const hello = await put("hello");
  async function sweep(options?: Parameters<typeof files.sweep>[0]) {
    const findings = [];
    for await (const finding of files.sweep(options)) findings.push(finding);
    return findings;
  }
  return { files, abc, hello, sweep };
}

test("sweep reports no expired names below from", async (t) => {
  const { sweep } = await fixture(t);
  assert.deepEqual(await sweep(range), []);
});

test("sweep deletes no names below from", async (t) => {
  const { files, sweep, abc, hello } = await fixture(t);
  const findings = await sweep({ ...range, delete: true });
  for (const entry of [abc, hello]) {
    const ids = [];
    assert.ok(entry.name);
    for await (const found of files.find({ pattern: entry.name })) ids.push(found.id);
    assert.deepEqual(ids, [entry.id]);
  }
  assert.deepEqual(findings, []);
});

test("only a later checkpoint advances the sweep", async (t) => {
  const { sweep, abc, hello } = await fixture(t);
  const after = hello.hash;
  assert.deepEqual(await sweep({ from: "c", after }), []);
  assert.deepEqual(
    (await sweep({ from: "2", after })).map((f) => [f.kind, f.hash]),
    [["expired", abc.hash]],
  );
});

test("split and resumed sweeps match a full sweep", async (t) => {
  const { files, sweep, abc, hello } = await fixture(t);
  await files.put(Buffer.from("live"), { name: "live" });
  const full = await sweep();
  assert.deepEqual(
    full.map((f) => f.hash),
    [hello.hash, abc.hash],
  );
  const first = await sweep({ before: abc.hash });
  assert.deepEqual([...first, ...(await sweep({ from: abc.hash, after: early }))], full);
  assert.deepEqual([...first, ...(await sweep({ after: hello.hash }))], full);
});
