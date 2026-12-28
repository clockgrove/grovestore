import assert from "node:assert/strict";
import { it } from "node:test";
import { openBlobStore, openFiles, serveStore, StoreError, withRules } from "../src/core.ts";

const csv = new TextEncoder().encode("a,b\n1,2\n");

async function upload(contentTypes: readonly string[], contentType: string) {
  const files = openFiles(await openBlobStore("memory:"));
  const handler = serveStore(files, { authorize: () => ({ contentTypes }) });
  return handler(
    new Request("https://app.test/data.csv", {
      method: "PUT",
      headers: { "content-type": contentType, "content-length": String(csv.length) },
      body: csv,
    }),
  );
}

it("grants and rules normalize exact types and families", async () => {
  const contentType = "Text/Csv; charset=utf-8";
  for (const types of [
    "text/plain, text/csv".split(","),
    [" TEXT/CSV ; charset=ascii "],
    [" Text/* ; charset=ascii "],
  ]) {
    const store = withRules(await openBlobStore("memory:"), { types });
    const hash = await store.put(csv, { contentType });
    assert.equal(await store.has(hash), true);
    assert.equal((await upload(types, contentType)).status, 201);
    await assert.rejects(store.put(csv, { contentType: "application/csv" }), { rule: "type" });
    assert.equal((await upload(types, "application/csv")).status, 415);
  }
});

it("grants and rules reject invalid entries even after a matching type", async () => {
  const store = await openBlobStore("memory:");
  for (const entry of ["text", "text/c sv", " ; charset=utf-8", "*/csv"]) {
    const types = ["text/csv", entry];
    assert.throws(() => withRules(store, { types }), { kind: "invalid_input" });
    const response = await upload(types, "text/csv");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { kind: "invalid_input" } });
  }
});

it("reports rejected grant content types only to onError", async () => {
  const files = openFiles(await openBlobStore("memory:"));
  const errors: unknown[] = [];
  const handler = serveStore(files, {
    authorize: () => ({ contentTypes: ["csv"] }),
    onError: (error) => errors.push(error),
  });
  const response = await handler(new Request("https://app.test/data.csv"));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { kind: "invalid_input" } });
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof StoreError);
  assert.equal(errors[0].kind, "invalid_input");
  assert.deepEqual(errors[0].details, { operation: "serveStore", type: "csv" });
});
