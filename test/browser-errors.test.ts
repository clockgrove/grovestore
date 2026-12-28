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

it("XHR upload preserves the refusal status when the body breaks", async (t) => {
  const globals = globalThis as { XMLHttpRequest?: unknown };
  const original = Object.getOwnPropertyDescriptor(globals, "XMLHttpRequest");
  t.after(() => {
    if (original) Object.defineProperty(globals, "XMLHttpRequest", original);
    else delete globals.XMLHttpRequest;
  });
  const client = createFileClient({ baseUrl: "https://example.org/files" });
  for (const [status, kind] of [
    [401, "unauthenticated"],
    [403, "forbidden"],
    [413, "invalid_input"],
  ] as const) {
    globals.XMLHttpRequest = class {
      HEADERS_RECEIVED = 2;
      readyState = 0;
      status = 0;
      upload = {};
      onreadystatechange?: () => void;
      onerror?: () => void;
      open() {}
      setRequestHeader() {}
      send() {
        this.readyState = this.HEADERS_RECEIVED;
        this.status = status;
        this.onreadystatechange?.();
        // A network error resets the response before DONE and error fire.
        this.readyState = 4;
        this.status = 0;
        this.onreadystatechange?.();
        this.onerror?.();
      }
    };
    await assert.rejects(
      client.upload(new Blob(["data"]), { name: "file", reuse: false }),
      (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, kind);
        assert.equal(error.details.status, status);
        return true;
      },
    );
  }
});
