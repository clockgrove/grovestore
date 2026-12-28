import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { openBlobStore } from "../src/blob-store.ts";
import { blockHash, generatedStream, MiB } from "./helpers/memory.ts";

test("vercel-blob sends a whole request again through Node fetch after 503", async (t) => {
  const received: string[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method !== "PUT") {
      response.writeHead(404).end(JSON.stringify({ error: { code: "not_found" } }));
      return;
    }
    const digest = createHash("sha256");
    for await (const chunk of request) digest.update(chunk);
    received.push(digest.digest("hex"));
    if (received.length === 1) {
      response.writeHead(503).end(JSON.stringify({ error: { code: "service_unavailable" } }));
      return;
    }
    response.end(
      JSON.stringify({
        url: "https://abc123.private.blob.vercel-storage.com/object",
        pathname: "object",
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const saved = process.env.VERCEL_BLOB_API_URL;
  t.after(() => {
    if (saved === undefined) delete process.env.VERCEL_BLOB_API_URL;
    else process.env.VERCEL_BLOB_API_URL = saved;
    server.closeAllConnections();
    server.close();
  });
  process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = await openBlobStore("vercel-blob://abc123/media", {
    credentialSources: [
      {
        name: "vercel",
        async resolve() {
          return { kind: "bearer", token: "vercel_blob_rw_abc123_secret" };
        },
      },
    ],
  });
  const size = 8 * MiB;
  const hash = blockHash(size);
  assert.equal(await store.put(generatedStream(size)), hash);
  assert.deepEqual(received, [hash, hash]);
});
