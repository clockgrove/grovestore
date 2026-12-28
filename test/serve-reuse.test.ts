import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { openBlobStore, openFiles, serveStore, withRules } from "../src/index.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const bytes = "reused bytes";
const hash = sha(bytes);

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function files(options: { reuseStored?: boolean; authorize?: () => unknown } = {}) {
  const store = await openBlobStore("memory://reuse");
  await store.put(new TextEncoder().encode(bytes));
  const handler = serveStore(openFiles(store), {
    basePath: "/files",
    authorize: (options.authorize ?? (() => true)) as () => boolean,
    ...(options.reuseStored === undefined ? {} : { reuseStored: options.reuseStored }),
  });
  return handler;
}

describe("serveStore reuseStored", () => {
  it("records a name for bytes the store holds", async () => {
    const handler = await files({ reuseStored: true });
    const response = await handler(
      post("/files/other.txt?stored", { hash, size: bytes.length, contentType: "text/plain" }),
    );
    assert.equal(response.status, 201);
    const entry = (await response.json()) as { name: string; hash: string };
    assert.equal(entry.name, "other.txt");
    assert.equal(entry.hash, hash);
    const got = await handler(new Request("http://localhost/files/other.txt"));
    assert.equal(await got.text(), bytes);
  });

  it("answers not_found for an unknown hash or a wrong size", async () => {
    const handler = await files({ reuseStored: true });
    const unknown = await handler(
      post("/files/other.txt?stored", { hash: sha("nothing"), size: 7 }),
    );
    assert.equal(unknown.status, 404);
    assert.equal(
      ((await unknown.json()) as { error: { kind: string; reason: string } }).error.kind,
      "not_found",
    );
    const wrong = await handler(post("/files/other.txt?stored", { hash, size: bytes.length + 1 }));
    assert.equal(wrong.status, 404);
  });

  it("answers 501 no_reuse when the option is off", async () => {
    const handler = await files();
    const response = await handler(post("/files/other.txt?stored", { hash, size: bytes.length }));
    assert.equal(response.status, 501);
    assert.deepEqual(await response.json(), { error: { kind: "unsupported", reason: "no_reuse" } });
  });

  it("refuses a caller that is not allowed, even with the option off", async () => {
    const handler = await files({ authorize: (): boolean => false });
    const response = await handler(post("/files/other.txt?stored", { hash, size: bytes.length }));
    assert.equal(response.status, 403);
    assert.equal(
      ((await response.json()) as { error: { kind: string; reason: string } }).error.reason,
      "not_allowed",
    );
  });

  it("refuses a content type the grant does not allow", async () => {
    const handler = await files({
      reuseStored: true,
      authorize: () => ({ contentTypes: ["image/*"] }),
    });
    const response = await handler(
      post("/files/other.txt?stored", { hash, size: bytes.length, contentType: "text/plain" }),
    );
    assert.equal(response.status, 415);
  });

  it("answers for a blob store keyed by hash", async () => {
    const store = await openBlobStore("memory://reuse-blobs");
    await store.put(new TextEncoder().encode(bytes));
    const handler = serveStore(store, { authorize: () => true, reuseStored: true });
    const held = await handler(post(`/${hash}?stored`, { size: bytes.length }));
    assert.equal(held.status, 200);
    assert.deepEqual(await held.json(), { hash, size: bytes.length });
    const other = sha("absent");
    const missing = await handler(post(`/${other}?stored`, { size: 6 }));
    assert.equal(missing.status, 404);
  });

  it("refuses a cross-origin request", async () => {
    const handler = await files({ reuseStored: true });
    const response = await handler(
      post(
        "/files/other.txt?stored",
        { hash, size: bytes.length },
        { origin: "https://evil.test" },
      ),
    );
    assert.equal(response.status, 403);
    assert.equal(
      ((await response.json()) as { error: { kind: string; reason: string } }).error.reason,
      "cross_origin",
    );
  });
});

describe("serveStore reuseStored over withRules", () => {
  it("rejects a disallowed reuse name before looking up a missing hash", async () => {
    const store = await openBlobStore("memory://reuse-name");
    const handler = serveStore(openFiles(withRules(store, { names: /^ok/ })), {
      basePath: "/files",
      authorize: () => true,
      reuseStored: true,
    });
    const response = await handler(post("/files/bad.txt?stored", { hash, size: bytes.length }));
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error: { kind: "invalid_input", rule: "name" } });
  });

  it("checks the store's rules before it records a name", async () => {
    const html = "<p>twenty-five bytes!</p>";
    const base = await openBlobStore("memory://reuse-rules");
    await base.put(new TextEncoder().encode(html));
    const handler = serveStore(
      openFiles(withRules(base, { types: ["image/*"], names: /\.png$/, maxSize: 100 })),
      { basePath: "/files", authorize: () => true, reuseStored: true },
    );
    const put = await handler(
      new Request("http://localhost/files/x.html", {
        method: "PUT",
        headers: { "content-type": "text/html" },
        body: html,
      }),
    );
    const reused = await handler(
      post("/files/x.html?stored", {
        hash: sha(html),
        size: html.length,
        contentType: "text/html",
      }),
    );
    assert.equal(reused.status, put.status);
    assert.equal(reused.status, 422);
    assert.deepEqual(await reused.json(), await put.json());
    const listed = await handler(new Request("http://localhost/files/x.html"));
    assert.equal(listed.status, 404);
  });
});
