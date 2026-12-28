import assert from "node:assert/strict";
import { openAsBlob } from "node:fs";
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createFileClient, hashFile, StoreError } from "../src/browser.ts";

it("reports an unreadable file like the hash worker", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "browser-hash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "file");
  await writeFile(path, "picked");
  const file = await openAsBlob(path);
  await unlink(path);

  await assert.rejects(hashFile(file, { worker: false }), (error) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, "unavailable");
    assert.ok(error.cause instanceof Error);
    assert.equal(error.message, error.cause.message);
    return true;
  });
});

for (const operation of ["upload", "list", "download", "remove", "reuse"] as const) {
  function request(status: number, cancel?: AbortController) {
    const signal = cancel?.signal;
    const client = createFileClient({
      baseUrl: "https://example.org/files",
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                cancel?.abort(reason);
                controller.error(new Error("interrupted"));
              },
            },
            { highWaterMark: 0 },
          ),
          { status },
        ),
    });
    if (operation === "list") return client.list({ signal });
    if (operation === "download") return client.download("file", { signal });
    if (operation === "remove") return client.remove("file", { signal });
    return client.upload(new Blob(["data"]), {
      name: "file",
      reuse: operation === "reuse",
      signal,
    });
  }

  const reason = new Error("cancelled");
  it(`${operation} preserves the abort reason while reading a refusal`, async () => {
    await assert.rejects(request(403, new AbortController()), (error) => error === reason);
  });

  it(`${operation} uses the status when the refusal body breaks`, async () => {
    await assert.rejects(request(401), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unauthenticated");
      assert.equal(error.details.status, 401);
      return true;
    });
  });
}
