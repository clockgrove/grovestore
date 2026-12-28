import assert from "node:assert/strict";
import { it } from "node:test";
import { markerKey, parseMarker } from "../src/blob-store-files.ts";
import { openBlobStore, openFiles } from "../src/core.ts";

async function all<T>(items: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

const last = 36 ** 9 - 2;
const hash = "a".repeat(64);
const id = "000000000-0000000000000000";

it("round-trips both expiry boundaries and no expiry through markers and sweep", async () => {
  const files = openFiles(await openBlobStore("memory:"));
  for (const [ms, field] of [
    [0, "000000000"],
    [last, "zzzzzzzzy"],
    [undefined, "zzzzzzzzz"],
  ] as const) {
    const expiresAt = ms === undefined ? undefined : new Date(ms);
    const entry = await files.put(field, expiresAt ? { expiresAt } : {});
    const key = markerKey(entry.hash, expiresAt, entry.id);
    assert.equal(key, `hashes/${entry.hash}/${field}/${entry.id}`);
    const marker = parseMarker(key);
    assert.ok(marker);
    assert.deepEqual(marker.expiresAt, expiresAt);
    const refs = await all(files.withHash(entry.hash));
    assert.deepEqual(refs, [{ hash: entry.hash, id: entry.id, ...(expiresAt && { expiresAt }) }]);
  }
  const findings = await all(files.sweep({ keepWrittenWithinMs: 0 }));
  assert.deepEqual(findings.map((f) => f.kind).sort(), ["expired", "unused"]);
  const expired = findings.find((f) => f.kind === "expired");
  assert.deepEqual(expired?.entry.expiresAt, new Date(0));
});

it("rejects the reserved expiry and out-of-range dates before writing", async () => {
  const store = await openBlobStore("memory:");
  const files = openFiles(store);
  for (const ms of [last + 1, last + 2, Date.UTC(9999, 0), -1, Number.NaN]) {
    const expiresAt = new Date(ms);
    await assert.rejects(files.put("dated", { expiresAt }), { kind: "invalid_input" });
    assert.throws(() => markerKey(hash, expiresAt, id), { kind: "invalid_input" });
  }
  assert.ok(store.list);
  assert.deepEqual(await all(store.list()), []);
});

it("ignores malformed expiry fields instead of parsing a numeric prefix", () => {
  for (const field of ["00000000", "1000000000", "00000000!", "00000000A"]) {
    assert.equal(parseMarker(`hashes/${hash}/${field}/${id}`), undefined);
  }
});
