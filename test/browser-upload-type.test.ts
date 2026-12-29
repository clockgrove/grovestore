import assert from "node:assert/strict";
import { it } from "node:test";
import { createFileClient, type FileClientOptions } from "../src/browser.ts";
import { openBlobStore, openFiles, serveStore } from "../src/index.ts";

let counter = 0;
const png = { "content-type": "image/png" };
const file = (type = "") => new File(["bytes"], "notes.md", { type });

async function setup({
  headers,
  reuseStored = true,
  held = false,
  contentTypes,
}: {
  headers?: FileClientOptions["headers"];
  reuseStored?: boolean;
  held?: boolean;
  contentTypes?: string[];
} = {}) {
  const store = await openBlobStore(`memory://upload-type-${counter++}`);
  if (held) await store.put(new Uint8Array(await file().arrayBuffer()));
  const handler = serveStore(openFiles(store), {
    basePath: "/files",
    reuseStored,
    authorize: () => (contentTypes ? { contentTypes } : true),
  });
  const requests: Request[] = [];
  const client = createFileClient({
    baseUrl: "http://localhost/files",
    headers,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return handler(request);
    },
  });
  return { client, requests, handler };
}

it("treats an empty option like omission across reuse modes", async () => {
  for (const reuseStored of [true, false]) {
    for (const held of [true, false]) {
      for (const reuse of [undefined, false]) {
        async function upload(options: { contentType?: string }) {
          const { client } = await setup({ reuseStored, held });
          const result = await client.upload(file(), { ...options, reuse });
          assert.equal(result.skipped, reuseStored && held && reuse !== false);
          assert.ok(!("contentType" in result.entry));
          const { id: _id, storedAt: _storedAt, ...entry } = result.entry;
          return { ...result, entry };
        }
        assert.deepEqual(await upload({ contentType: "" }), await upload({}));
      }
    }
  }
});

it("an image grant accepts the client header with or without reuse", async () => {
  for (const reuse of [undefined, false]) {
    const { client } = await setup({ headers: png, contentTypes: ["image/*"] });
    const result = await client.upload(file(), { reuse });
    assert.equal(result.entry.contentType, "image/png");
    assert.equal(result.skipped, false);
  }
});

it("held bytes retain the client header type", async () => {
  const { client } = await setup({ headers: png, held: true });
  const result = await client.upload(file());
  assert.equal(result.entry.contentType, "image/png");
  assert.equal(result.skipped, true);
});

it("explicit and file types take precedence while the reuse request stays JSON", async () => {
  for (const held of [true, false]) {
    for (const contentType of ["text/plain", undefined]) {
      const { client, requests } = await setup({ headers: png, held });
      const result = await client.upload(file("text/markdown"), { contentType });
      assert.equal(result.entry.contentType, contentType ?? "text/markdown");
      assert.equal(requests[0]?.method, "POST");
      assert.equal(requests[0]?.headers.get("content-type"), "application/json");
    }
  }
});

it("rejects a disallowed type with 415", async () => {
  for (const reuse of [undefined, false]) {
    const { client } = await setup({ headers: png, contentTypes: ["text/*"], held: true });
    await assert.rejects(client.upload(file(), { reuse }), {
      details: { status: 415, kind: "invalid_input", reason: "type_not_allowed" },
    });
  }
});

it("keeps the selected type when refreshing headers for PUT", async () => {
  let calls = 0;
  const { client, requests } = await setup({
    headers: () => ({
      "content-type": ++calls === 1 ? "image/png" : "text/plain",
      "x-request": String(calls),
    }),
  });
  const result = await client.upload(file(), { contentType: "" });
  assert.equal(result.entry.contentType, "image/png");
  assert.equal(requests[1]?.headers.get("x-request"), "2");
});

it("refuses a non-string JSON type even when reuse is disabled", async () => {
  const { handler } = await setup({ reuseStored: false });
  const response = await handler(
    new Request("http://localhost/files/notes.md?stored", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hash: "0".repeat(64), size: 5, contentType: 42 }),
    }),
  );
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: { kind: "invalid_input", reason: "bad_content_type" },
  });
});
