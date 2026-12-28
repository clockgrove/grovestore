import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { type BlobStore, openBlobStore, openFiles, withRules } from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

function source(state: string) {
  if (state === "consumed Request body") {
    const request = new Request("https://example.com", { method: "POST", body: "AAABBB" });
    assert.ok(request.body);
    return request.body;
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("AAA"));
      controller.enqueue(new TextEncoder().encode("BBB"));
      controller.close();
    },
  });
}

async function readStream(state: string) {
  const stream = source(state);
  const reader = stream.getReader();
  if (state === "half-read stream") {
    await reader.read();
  } else {
    while (!(await reader.read()).done) {
      // Drain the stream, then release the lock so only the prior read disqualifies it.
    }
  }
  reader.releaseLock();
  return stream;
}

type Write = (store: BlobStore, stream: ReadableStream<Uint8Array>) => Promise<unknown>;
const writes: Record<string, Write> = {
  put: (store, stream) => store.put(stream),
  "files.put": (store, stream) => openFiles(store).put(stream),
  "compressed files.put": (store, stream) => openFiles(store).put(stream, { compress: true }),
  "put with content rules": (store, stream) =>
    withRules(store, { checks: [() => true] }).put(stream),
};

for (const [path, write] of Object.entries(writes)) {
  for (const state of ["fully read stream", "half-read stream", "consumed Request body"]) {
    test(`${path} rejects a ${state} without storing anything`, async (t) => {
      const dir = await tempDir("read-stream-");
      t.after(() => cleanup(dir));
      const store = await openBlobStore(pathToFileURL(dir).href);
      const stream = await readStream(state);
      await assert.rejects(write(store, stream), { kind: "invalid_input" });
      assert.deepEqual(await readdir(dir), []);
    });
  }
}
