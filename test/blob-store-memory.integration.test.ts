import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { openBlobStore, StoreRegistry } from "../src/blob-store.ts";
import { createFallbackAdapter } from "../src/blob-store-combine.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { withStoreFaults } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { blockHash, CEILING, generatedStream, MiB, SIZES } from "./helpers/memory.ts";

async function fresh(t: TestContext) {
  const dir = await tempDir("blob-memory");
  t.after(() => cleanup(dir));
  return dir;
}

function open(dir: string) {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
}

test("keeps an accepted fallback stream below the memory ceiling", async (t) => {
  async function child() {
    const dir = await fresh(t);
    const adapter = withStoreFaults(fileAdapter, () => undefined);
    return openBlobStore(pathToFileURL(dir).href, { adapters: [adapter] });
  }
  const main = await child();
  const copy = await child();
  const adapter = createFallbackAdapter({ stores: [main, copy], write: "all" });
  const store = await openBlobStore("fallback:", { adapters: [adapter] });
  const size = SIZES[0];
  const hash = blockHash(size);
  const used = () => {
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };
  const baseline = used();
  let peak = baseline;
  const source = generatedStream(size).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        peak = Math.max(peak, used());
        controller.enqueue(chunk);
      },
    }),
  );
  assert.equal(await store.putStream(hash, source, { size }), hash);
  assert.ok(peak - baseline < CEILING, `upload retained ${peak - baseline} bytes`);
  for (const child of [main, copy]) assert.equal((await child.stat(hash)).size, size);
});

test("stores a stream in flat memory", { timeout: 900_000 }, async (t) => {
  const collect = runInNewContext("gc") as () => void;
  const used = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const store = await open(await fresh(t));
  const temp = await fresh(t);
  const peaks: number[] = [];
  for (const size of SIZES) {
    collect();
    await new Promise((resolve) => setTimeout(resolve, 50));
    collect();
    const baseline = used();
    let peak = baseline;
    const sampler = setInterval(() => {
      peak = Math.max(peak, used());
    }, 10);
    let stored: string;
    try {
      stored = await store.put(generatedStream(size), { tempDir: temp });
    } finally {
      clearInterval(sampler);
    }
    assert.equal(stored, blockHash(size));
    peaks.push(peak - baseline);
    console.log(`unhashed ${size / MiB} MiB: peak ${((peak - baseline) / MiB).toFixed(1)} MiB`);
    assert.equal(await store.remove?.(stored), true);
  }
  assert.ok(CEILING < SIZES[0]);
  for (const peak of peaks) assert.ok(peak < CEILING, `peak ${peak / MiB} MiB`);
});
