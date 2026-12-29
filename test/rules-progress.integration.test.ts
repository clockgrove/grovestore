import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { openBlobStore, type StoreRules, type TransferProgress, withRules } from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const bytes = new Uint8Array(4000);
bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const hash = sha256Hex(bytes);
const checks = [() => true];

async function upload(t: TestContext, layers: StoreRules[], known = true) {
  const dir = await tempDir("rules-progress");
  t.after(() => cleanup(dir));
  const base = await openBlobStore(pathToFileURL(dir).href);
  const store = layers.reduce((inner, rules) => withRules(inner, rules), base);
  const events: TransferProgress[] = [];
  const onProgress = (event: TransferProgress) => events.push(event);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (offset) await delay(120);
        controller.enqueue(bytes.slice(offset, offset + 1000));
        offset += 1000;
        if (offset === bytes.length) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const result = known
    ? await store.putStream(hash, stream, { size: bytes.length, onProgress })
    : await store.put(stream, { onProgress });
  assert.equal(result, hash);
  return events;
}

const cases: [string, StoreRules[]][] = [
  ["checks", [{ checks }]],
  ["variants with types", [{ types: ["image/png"] }]],
  ["variants with matchType", [{ matchType: true }]],
  ["variants with nested rules", [{ checks, maxSize: 5000 }, { checks }]],
];

for (const [name, layers] of cases) {
  test(`putStream with ${name} reports the total through a single completion`, async (t) => {
    const events = await upload(t, layers);
    assert.deepEqual(
      events,
      [1000, 2000, 3000, 4000].map((bytes) => ({ bytes, total: 4000 })),
    );
  });
}

test("put with a size cap keeps the total unknown until the last call", async (t) => {
  const events = await upload(t, [{ checks, maxSize: 5000 }], false);
  assert.deepEqual(events, [
    { bytes: 1000 },
    { bytes: 2000 },
    { bytes: 3000 },
    { bytes: 4000 },
    { bytes: 4000, total: 4000 },
  ]);
});
