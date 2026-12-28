import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { openBlobStore } from "../src/blob-store.ts";

const backend = () =>
  memoryAdapter.open(new URL("memory:"), { fetch, credential: async () => undefined });

const expected = [1, 2, 3];

for (const kind of ["Buffer", "Uint8Array"]) {
  describe(`memory store copies ${kind} bytes`, () => {
    function input() {
      const bytes = [0, ...expected, 4];
      return (kind === "Buffer" ? Buffer.from(bytes) : new Uint8Array(bytes)).subarray(1, 4);
    }

    for (const change of ["input", "output"]) {
      it(`preserves a blob after changing the ${change}`, async () => {
        const store = await openBlobStore("memory:");
        const bytes = input();
        const hash = await store.put(bytes);
        const target = change === "input" ? bytes : await store.get(hash);
        target.fill(0);
        assert.deepEqual([...(await store.get(hash))], expected);
      });

      it(`preserves a record after changing the ${change}`, async () => {
        const { records } = await backend();
        assert.ok(records);
        const bytes = input();
        await records.put("key", bytes);
        const target = change === "input" ? bytes : await records.get("key");
        assert.ok(target);
        target.fill(0);
        const read = await records.get("key");
        assert.ok(read);
        assert.deepEqual([...read], expected);
      });
    }

    it("preserves a sent part and the completed blob", async () => {
      const store = await backend();
      const { parts } = store;
      assert.ok(parts);
      const bytes = input();
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const md5 = createHash("md5").update(bytes).digest("hex");
      const id = await parts.begin(sha256, bytes.length);
      await parts.sendPart(sha256, id, { number: 1, bytes, sha256, md5 });
      bytes.fill(0);
      const manifest = [{ number: 1, size: bytes.length, sha256, md5 }];
      assert.deepEqual(await parts.listParts(sha256, id), manifest);
      await parts.complete(sha256, id, manifest);
      const read = await store.get(sha256);
      assert.deepEqual([...read], expected);
      read.fill(0);
      assert.deepEqual([...(await store.get(sha256))], expected);
    });
  });
}
