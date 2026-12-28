import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { openBlobStore, openFiles, serveStore } from "../src/index.ts";

async function upload(route: "files" | "blobs", maxSize: unknown, body: string) {
  const store = await openBlobStore("memory:");
  const files = openFiles(store);
  const errors: unknown[] = [];
  const handler = serveStore(route === "files" ? files : store, {
    authorize: () => ({ maxSize: maxSize as number }),
    onError: (error) => errors.push(error),
  });
  const hash = createHash("sha256").update(body).digest("hex");
  const response = await handler(
    new Request(`https://app.test/${hash}`, {
      method: "PUT",
      headers: { "content-length": String(body.length) },
      body,
    }),
  );
  const entries: string[] = [];
  for await (const entry of files.find({ prefix: "" })) entries.push(entry.id);
  return {
    response,
    errors,
    stored: await store.has(hash),
    entries,
  };
}

for (const route of ["files", "blobs"] as const) {
  for (const limit of [NaN, -1, 1.5, "2", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    test(`${route} reject invalid grant maxSize ${limit}`, async () => {
      const { response, errors, stored, entries } = await upload(route, limit, "x");
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: { kind: "internal" } });
      assert.equal(errors.length, 1);
      assert.ok(errors[0] instanceof TypeError);
      assert.equal(
        errors[0].message,
        "authorize must return a non-negative safe integer for maxSize",
      );
      assert.equal(stored, false);
      assert.deepEqual(entries, []);
    });
  }

  test(`${route} enforce whole grant maxSize including zero`, async () => {
    for (const limit of [0, 2]) {
      const allowed = await upload(route, limit, "x".repeat(limit));
      assert.equal(allowed.response.status, 201);
      assert.equal(allowed.stored, true);
      const refused = await upload(route, limit, "x".repeat(limit + 1));
      assert.equal(refused.response.status, 413);
      assert.deepEqual(await refused.response.json(), {
        error: { kind: "invalid_input", reason: "too_large" },
      });
      assert.equal(refused.stored, false);
      assert.deepEqual(refused.entries, []);
    }
  });
}
