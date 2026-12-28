import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, openFiles, withRules } from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function disk(t: TestContext) {
  const dir = await tempDir("compress-limits");
  t.after(async () => {
    await cleanup(dir);
  });
  return openBlobStore(pathToFileURL(`${dir}/`).href);
}

it("stops a compressed stream at the size rule and removes the spool", async (t) => {
  const dir = await tempDir("compress-spool");
  t.after(async () => {
    await cleanup(dir);
  });
  const maxSize = 1024 * 1024;
  const files = openFiles(withRules(await disk(t), { maxSize }));
  const chunk = new Uint8Array(64 * 1024);
  let pulls = 0;
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(chunk);
      if (++pulls === 256) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(files.put(source, { compress: true, tempDir: dir }), {
    name: "RuleError",
    rule: "size",
  });
  assert.deepEqual(await readdir(dir), []);
  assert.ok(
    pulls > maxSize / chunk.length && pulls <= maxSize / chunk.length + 2,
    `${pulls} pulls`,
  );
  assert.ok(cancelled);
});

it("validates maxSize and tempDir before reading either source", async (t) => {
  const files = openFiles(withRules(await disk(t), { maxSize: 100 }));
  for (const [key, values, message] of [
    [
      "maxSize",
      [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, null, "1", false],
      "put takes a maxSize, a non-negative integer",
    ],
    ["tempDir", ["", null, 1, false, {}], "put takes a tempDir, a folder path"],
  ] as const) {
    for (const value of values) {
      for (const compress of [false, true]) {
        let pulls = 0;
        const source = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        await assert.rejects(files.put(source, { compress, [key]: value }), {
          name: "StoreError",
          kind: "invalid_input",
          message,
          details: { operation: "put", [key]: value },
        });
        assert.equal(pulls, 0);
      }
    }
  }
});

it("counts original UTF-8 bytes against the tighter limit with or without gzip", async (t) => {
  const maxSize = 4096;
  const store = withRules(await disk(t), { maxSize });
  const files = openFiles(withRules(store, { maxSize: maxSize * 2 }));
  const text = "é".repeat(maxSize / 2);
  for (const compress of [false, true]) {
    const entry = await files.put(text, { compress, maxSize });
    assert.equal(entry.originalSize ?? entry.size, maxSize);
    assert.equal(entry.encoding, compress ? "gzip" : undefined);
    await assert.rejects(files.put(text + "x", { compress, maxSize: maxSize + 1 }), {
      name: "RuleError",
      rule: "size",
      details: { rule: "size", maxSize, size: maxSize },
    });
    for (const cap of [maxSize - 1, maxSize]) {
      await assert.rejects(files.put(text + "x", { compress, maxSize: cap }), {
        name: "StoreError",
        kind: "invalid_input",
        details: { operation: "put", maxSize: cap },
      });
    }
  }
});
