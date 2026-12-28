import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, withRules } from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const bytes = Uint8Array.of(42);
const hash = sha256Hex(bytes);
const invalid = { kind: "invalid_input" };

async function fileStore(t: TestContext, rules: boolean) {
  const dir = await tempDir("put-stream-input-");
  t.after(() => cleanup(dir));
  const store = await openBlobStore(pathToFileURL(dir).href);
  return rules ? withRules(store, { checks: [() => true] }) : store;
}

for (const rules of [false, true]) {
  const label = rules ? "with content rules" : "without content rules";
  for (const [argument, key, size] of [
    ["uppercase hash", hash.toUpperCase(), 1],
    ["short hash", hash.slice(1), 1],
    ["non-hex hash", "g".repeat(64), 1],
    ["string size", hash, "1"],
  ] as const) {
    test(`putStream rejects invalid arguments before reading ${label} (${argument})`, async (t) => {
      const store = await fileStore(t, rules);
      let pulls = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.enqueue(bytes);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      await assert.rejects(store.putStream(key, stream, { size: size as number }), invalid);
      assert.equal(pulls, 0);
    });
  }

  test(`putStream rejects invalid arguments ${label} (bytes instead of a stream)`, async (t) => {
    const store = await fileStore(t, rules);
    await assert.rejects(store.putStream(hash, bytes as never, { size: 1 }), invalid);
    assert.equal(await store.has(hash), false);
  });

  for (const state of ["locked", "partially read", "fully read"]) {
    test(`putStream rejects unusable streams immediately ${label} (${state})`, async (t) => {
      const store = await fileStore(t, rules);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          if (state === "partially read") controller.enqueue(bytes);
          controller.close();
        },
      });
      const reader = stream.getReader();
      if (state === "locked") t.after(() => reader.releaseLock());
      else {
        await reader.read();
        reader.releaseLock();
      }
      const controller = new AbortController();
      const upload = store.putStream(hash, stream, { size: 1, signal: controller.signal });
      // Argument rejection must precede an abort on the next event loop turn.
      const abort = setImmediate(() => controller.abort());
      t.after(() => clearImmediate(abort));
      await assert.rejects(upload, invalid);
    });
  }
}
