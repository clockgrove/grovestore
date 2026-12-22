import assert from "node:assert/strict";
import { test } from "node:test";
import { openBlobStore, openFiles } from "../src/core.ts";

const all = async <T>(
  it: AsyncIterable<T> | Iterable<T> | Promise<AsyncIterable<T> | Iterable<T>>,
) => {
  const out: T[] = [];
  for await (const x of await it) out.push(x);
  return out;
};

async function setup(names: string[]) {
  const files = openFiles(await openBlobStore("memory:"));
  for (const name of names) await files.put(new TextEncoder().encode(name), { name });
  const find = async (pattern: string) =>
    (await all(files.find({ pattern }))).map((e) => e.name).sort();
  return { files, find };
}

test("** matches any number of parts, including none", async () => {
  const { find } = await setup(["runs/a.md", "runs/1/a.md", "runs/1/2/a.md", "runs/a.txt"]);
  assert.deepEqual(await find("runs/**/*.md"), ["runs/1/2/a.md", "runs/1/a.md", "runs/a.md"]);
});

test("* stays within one part", async () => {
  const { find } = await setup(["runs/a.md", "runs/1/a.md", "a.md"]);
  assert.deepEqual(await find("runs/*.md"), ["runs/a.md"]);
  assert.deepEqual(await find("*.md"), ["a.md"]);
});

test("? matches one character and not a slash", async () => {
  const { find } = await setup(["a/b", "ab", "a", "é1"]);
  assert.deepEqual(await find("a?b"), []);
  assert.deepEqual(await find("a?"), ["ab"]);
  assert.deepEqual(await find("?1"), ["é1"]);
});

test("** at the start and at the end", async () => {
  const { find } = await setup(["x/y/z.md", "z.md", "x/q", "x/y/q"]);
  assert.deepEqual(await find("**/z.md"), ["x/y/z.md", "z.md"]);
  assert.deepEqual(await find("x/**"), ["x/q", "x/y/q", "x/y/z.md"]);
});

test("** inside a part acts as *", async () => {
  const { find } = await setup(["ab", "a/b", "axxb"]);
  assert.deepEqual(await find("a**b"), ["ab", "axxb"]);
});

test("a pattern built to be slow finishes fast", async () => {
  const long = "a".repeat(200);
  const { find } = await setup([long, `${long}/${long}/${long}`, `${"a/".repeat(60)}a`]);
  for (const pattern of [`${"*a".repeat(30)}b`, `${"**/".repeat(20)}x`, `${"**/*a".repeat(15)}b`]) {
    const start = performance.now();
    assert.deepEqual(await find(pattern), []);
    assert.ok(performance.now() - start < 1000, pattern);
  }
});
