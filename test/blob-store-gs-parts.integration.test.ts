import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { googleAccount, googleSource } from "./helpers/store-fixture.ts";

const credentialSources = [googleSource(googleAccount())];
const mib = 1024 * 1024;
const bytes = Buffer.concat([
  Buffer.alloc(4 * mib, 1),
  Buffer.alloc(4 * mib, 2),
  Buffer.alloc(mib, 3),
]);
const hash = sha256Hex(bytes);
const first = "bytes 0-4194303/*";
const second = "bytes 4194304-8388607/*";

const final = "bytes 8388608-*/*";
const parts = [first, second, final];

async function setup(t: TestContext, failures: number[], refused = second) {
  const { adapter, knobs, stats } = await gsStub(t);
  const store = await openBlobStore("gs://my-bucket/pre", {
    adapters: [adapter],
    credentialSources,
  });
  const ranges: string[] = [];
  knobs.onUploadPart = (range) => {
    ranges.push(range);
    return range === refused ? (failures.shift() ?? 0) : 0;
  };
  return { store, ranges, stats, knobs };
}

for (const method of ["put", "putStream", "putFile"] as const) {
  for (const [index, part] of parts.entries()) {
    for (const fault of [503, 429, -1]) {
      test(`gs ${method} recovers when the ${["first", "second", "final"][index]} part gets ${fault === -1 ? "a disconnect" : fault}`, async (t) => {
        const { store, ranges, stats } = await setup(t, [fault], part);
        if (method === "putFile") {
          const dir = await tempDir("gs-parts");
          t.after(() => cleanup(dir));
          const path = join(dir, "input");
          await writeFile(path, bytes);
          assert.equal(await store.putFile(path), hash);
        } else if (method === "putStream") {
          assert.equal(
            await store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
            hash,
          );
        } else {
          assert.equal(await store.put(bytes), hash);
        }
        assert.deepEqual(ranges, parts.toSpliced(index, 0, part));
        assert.equal(stats.created, 1);
        assert.ok(bytes.equals(await store.get(hash)));
      });
    }
  }
}

test("gs putStream recovers a lost final answer without resending committed bytes", async (t) => {
  const { store, ranges, stats, knobs } = await setup(t, []);
  knobs.dropAfterCommit = 1;
  assert.equal(
    await store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
    hash,
  );
  assert.deepEqual(ranges, parts);
  assert.equal(stats.writes, 1);
  assert.ok(bytes.equals(await store.get(hash)));
});

for (const refused of [second, final]) {
  for (const status of [503, 403]) {
    test(`gs stops at the refused ${refused === second ? "second" : "final"} part on persistent ${status}`, async (t) => {
      const attempts = status === 403 ? 1 : 3;
      const { store, ranges, stats } = await setup(t, Array(attempts).fill(status), refused);
      await assert.rejects(store.put(bytes), (error: unknown) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, status === 403 ? "forbidden" : "unavailable");
        assert.equal(error.details?.status, status);
        return true;
      });
      assert.deepEqual(ranges, [
        ...parts.slice(0, parts.indexOf(refused)),
        ...Array(attempts).fill(refused),
      ]);
      assert.equal(stats.deleted, 1);
      assert.equal(stats.writes, 0);
      assert.equal(await store.has(hash), false);
    });
  }
}
