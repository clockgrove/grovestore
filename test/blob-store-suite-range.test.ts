import assert from "node:assert/strict";
import { test } from "node:test";
import { type RangeRead, type StoreAdapter, StoreError } from "../src/blob-store.ts";
import { runStoreSuite, type StoreSuiteReport } from "../src/blob-store-suite.ts";

const describeReport = (report: StoreSuiteReport) =>
  report.checks.map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`).join("\n");

const statusOf = (report: StoreSuiteReport, name: string) =>
  report.checks.find((c) => c.name === name)?.status;

function memoryRangeAdapter(
  slice: (bytes: Uint8Array, offset: number, length?: number) => RangeRead,
) {
  const blobs = new Map<string, Uint8Array>();
  const adapter: StoreAdapter = {
    scheme: "mem",
    open: () => ({
      async describe() {
        return { identity: "memory", auth: "none" };
      },
      async get(hash) {
        const found = blobs.get(hash);
        if (!found) throw new StoreError("not_found", "absent");
        return found;
      },
      async has(hash) {
        return blobs.has(hash);
      },
      async put(hash, bytes) {
        blobs.set(hash, bytes);
      },
      async getRange(hash, { offset, length }) {
        const found = blobs.get(hash);
        if (!found) throw new StoreError("not_found", "absent");
        return slice(found, offset, length);
      },
    }),
  };
  return adapter;
}

const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

test("the suite passes a store whose range read is correct and fails one that returns the wrong slice", async () => {
  const good = await runStoreSuite({
    adapter: memoryRangeAdapter((bytes, offset, length) => ({
      stream: streamOf(bytes.subarray(offset, length === undefined ? undefined : offset + length)),
      start: offset,
    })),
    uri: "mem://x",
  });
  assert.equal(statusOf(good, "range"), "passed", describeReport(good));
  const bad = await runStoreSuite({
    adapter: memoryRangeAdapter((bytes, offset, length) => ({
      stream: streamOf(bytes.subarray(0, length === undefined ? undefined : length)),
      start: offset,
    })),
    uri: "mem://x",
  });
  assert.equal(statusOf(bad, "range"), "failed", describeReport(bad));
});
