import assert from "node:assert/strict";
import { test } from "node:test";
import { writeZip } from "../src/blob-store-zip.ts";
import { openBlobStore, openFiles, withRules } from "../src/index.ts";
import { vercelStub } from "./helpers/vercel-stub.ts";

function archive(second: string) {
  const entries = ["first.txt", second].map((path) => ({
    path,
    size: 1,
    open: async () => new Blob(["x"]).stream(),
  }));
  return new Response(writeZip(entries)).arrayBuffer();
}

for (const [prefix, limit] of [
  ["", 832],
  ["p".repeat(199), 632],
] as const) {
  test(`unzip stores nothing when the second name exceeds the store limit of ${limit}`, async (t) => {
    const stub = await vercelStub(t, { prefix });
    const store = await openBlobStore(`vercel-blob://abc123/${prefix}`, {
      credentialSources: [
        { name: "vercel", resolve: async () => ({ kind: "bearer", token: stub.token }) },
      ],
    });
    const files = openFiles(store);
    const name = `${"a".repeat(199)}/`.repeat(5).slice(0, limit + 1);
    const refusal = { kind: "invalid_input", details: { reason: "too_long", maxLength: limit } };
    await assert.rejects(files.put("x", { name }), refusal);
    await assert.rejects(files.unzip(await archive(name)), refusal);
    assert.deepEqual(stub.held(), []);
  });
}

test("unzip stores nothing when a rule refuses the second prefixed name", async () => {
  const store = await openBlobStore("memory:");
  const files = openFiles(withRules(store, { names: (name) => name !== "copy/second.txt" }));
  const refusal = { rule: "name" };
  await assert.rejects(files.put("x", { name: "copy/second.txt" }), refusal);
  await assert.rejects(files.unzip(await archive("second.txt"), { prefix: "copy/" }), refusal);
  assert.ok(store.list);
  for await (const hash of store.list()) assert.fail(`Unexpected blob ${hash}`);
  for await (const file of files.find({ prefix: "" })) assert.fail(`Unexpected file ${file.id}`);
});
