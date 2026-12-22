import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type CallOptions,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
} from "../src/blob-store.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { runStoreSuite, type StoreSuiteReport } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const describeReport = (report: StoreSuiteReport) =>
  report.checks.map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`).join("\n");

const CANCEL_CHECKS = [
  "abort before the call",
  "abort put stream",
  "abort get stream",
  "abort list",
  "abort get file",
];

const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(parts));
    parts.push(value);
  }
};

/** Written the way a 1.1 adapter was: old arities, no signal anywhere. */
const oldAdapter = (): StoreAdapter => {
  const blobs = new Map<string, Uint8Array>();
  const backend: StoreBackend = {
    describe: async () => ({ identity: "old", auth: "none" }),
    get: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "missing");
      return bytes;
    },
    has: async (hash) => blobs.has(hash),
    put: async (hash, bytes) => {
      blobs.set(hash, bytes);
    },
    putStream: async (hash, source) => {
      blobs.set(hash, await collect(source()));
    },
    getStream: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "missing");
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    list: async function* () {
      yield* [...blobs.keys()];
    },
    remove: async (hash) => blobs.delete(hash),
  };
  return { scheme: "mem", open: async () => backend };
};

const memoryBackend = (
  seen: { count: number },
  options: { commitOnAbort?: boolean } = {},
): StoreBackend => {
  const blobs = new Map<string, Uint8Array>();
  const note = (call?: CallOptions) => {
    if (call?.signal) seen.count++;
  };
  return {
    describe: async (call) => {
      note(call);
      return { identity: "recording", auth: "none" };
    },
    get: async (hash, call) => {
      note(call);
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "missing");
      return bytes;
    },
    has: async (hash, call) => {
      note(call);
      return blobs.has(hash);
    },
    put: async (hash, bytes, call) => {
      note(call);
      blobs.set(hash, bytes);
    },
    putStream: async (hash, source, call) => {
      note(call);
      try {
        blobs.set(hash, await collect(source()));
      } catch (error) {
        if (options.commitOnAbort) blobs.set(hash, new Uint8Array([1]));
        throw error;
      }
    },
    getStream: async (hash, call) => {
      note(call);
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", "missing");
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
    list: async function* (call) {
      note(call);
      for (const hash of [...blobs.keys()]) {
        call?.signal?.throwIfAborted();
        yield hash;
      }
    },
    remove: async (hash, call) => {
      note(call);
      return blobs.delete(hash);
    },
  };
};

test("runStoreSuite checks cancellation on an adapter written for 1.1", async () => {
  const report = await runStoreSuite({ adapter: oldAdapter(), uri: "mem://x/" });
  assert.equal(report.passed, true, describeReport(report));
  for (const name of CANCEL_CHECKS) {
    assert.equal(report.checks.find((c) => c.name === name)?.status, "passed", name);
  }
});

test("runStoreSuite checks cancellation on an adapter that receives the signal", async () => {
  const seen = { count: 0 };
  const adapter: StoreAdapter = { scheme: "mem", open: async () => memoryBackend(seen) };
  const report = await runStoreSuite({ adapter, uri: "mem://x/" });
  assert.equal(report.passed, true, describeReport(report));
  for (const name of CANCEL_CHECKS) {
    assert.equal(report.checks.find((c) => c.name === name)?.status, "passed", name);
  }
  assert.ok(seen.count > 0, "the backend never received a signal");
});

test("runStoreSuite checks cancellation on the file store", async () => {
  const dir = await tempDir("suite-cancel");
  try {
    const report = await runStoreSuite({ adapter: fileAdapter, uri: pathToFileURL(dir).href });
    assert.equal(report.passed, true, describeReport(report));
    for (const name of CANCEL_CHECKS) {
      assert.equal(report.checks.find((c) => c.name === name)?.status, "passed", name);
    }
  } finally {
    await cleanup(dir);
  }
});

test("runStoreSuite fails an adapter that commits a write after the abort", async () => {
  const adapter: StoreAdapter = {
    scheme: "mem",
    open: async () => memoryBackend({ count: 0 }, { commitOnAbort: true }),
  };
  const report = await runStoreSuite({ adapter, uri: "mem://x/" });
  assert.equal(report.passed, false);
  assert.equal(report.checks.find((c) => c.name === "abort put stream")?.status, "failed");
});
