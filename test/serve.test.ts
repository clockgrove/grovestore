import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  type BlobStore,
  memoryAdapter,
  openBlobStore,
  openFiles,
  type ServeOptions,
  type StoreBackend,
  StoreError,
  StoreRegistry,
  serveStore,
} from "../src/core.ts";

const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const secret = "s".repeat(40);
const ORIGIN = "https://app.test";

type Handler = (request: Request) => Promise<Response>;

const send = (
  handler: Handler,
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: string | ReadableStream<Uint8Array> } = {},
) => {
  const { body } = init;
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : undefined;
  return handler(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
        ...init.headers,
      },
      body: bytes ?? body,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit),
  );
};

const allowAll = () => true;

async function setup(options: Partial<ServeOptions> = {}) {
  const store = await openBlobStore("memory:");
  const files = openFiles(store);
  const handler = serveStore(files, { authorize: allowAll, ...options });
  return { store, files, handler };
}

async function setupBlobs(options: Partial<ServeOptions> = {}) {
  const store = await openBlobStore("memory:");
  return { store, handler: serveStore(store, { authorize: allowAll, ...options }) };
}

async function direct(options: Partial<ServeOptions> = {}) {
  const backends: StoreBackend[] = [];
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter({
    scheme: "memory",
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      backends.push(backend);
      return {
        ...backend,
        async uploadLink(hash, { size, expiresInS }) {
          return {
            url: `https://bucket.test/${hash}`,
            method: "PUT" as const,
            headers: { "content-length": String(size) },
            expiresAt: new Date(Date.now() + expiresInS * 1000),
            expiresInS,
          };
        },
      };
    },
  });
  const store = await registry.open("memory:");
  const files = openFiles(store);
  const calls: string[] = [];
  const handler = serveStore(files, {
    authorize: (call) => {
      calls.push(call.operation);
      return true;
    },
    uploadSecret: secret,
    ...options,
  });
  const browser = (hash: string, bytes: Uint8Array) => backends[0]?.put?.(hash, bytes);
  return { store, files, handler, browser, calls };
}

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { kind: string; reason?: string } }).error;

async function names(files: ReturnType<typeof openFiles>, prefix = "") {
  const out: string[] = [];
  for await (const entry of files.find({ prefix })) out.push(entry.name ?? "");
  return out;
}

describe("serveStore setup", () => {
  it("needs an authorize function and a store", async () => {
    const store = await openBlobStore("memory:");
    assert.throws(
      () => serveStore(store, {} as ServeOptions),
      (e: StoreError) => e.kind === "invalid_input",
    );
    assert.throws(
      () => serveStore({} as BlobStore, { authorize: allowAll }),
      (e: StoreError) => e.kind === "invalid_input",
    );
    assert.throws(
      () => serveStore(store, { authorize: allowAll, uploadSecret: "short" }),
      (e: StoreError) => e.kind === "invalid_input",
    );
  });
});

describe("file routes", () => {
  it("uploads, lists, downloads and removes", async () => {
    const { files, handler } = await setup();
    const put = await send(handler, "PUT", "/docs/a%20b.txt", {
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(put.status, 201);
    const entry = (await put.json()) as { name: string; hash: string; size: number };
    assert.equal(entry.name, "docs/a b.txt");
    assert.equal(entry.hash, sha("hello"));
    assert.equal(entry.size, 5);
    assert.deepEqual(await names(files), ["docs/a b.txt"]);

    const list = await send(handler, "GET", "/?prefix=docs/");
    assert.equal(list.status, 200);
    const listed = (await list.json()) as { entries: { name: string }[]; truncated: boolean };
    assert.deepEqual(
      listed.entries.map((e) => e.name),
      ["docs/a b.txt"],
    );
    assert.equal(listed.truncated, false);
    const limited = await send(handler, "GET", "/?limit=1");
    assert.equal(limited.status, 200);
    assert.equal((await send(handler, "GET", "/?limit=0")).status, 400);

    const got = await send(handler, "GET", "/docs/a%20b.txt");
    assert.equal(got.status, 200);
    assert.equal(await got.text(), "hello");
    assert.equal(got.headers.get("content-type"), "text/plain");
    assert.equal(got.headers.get("content-length"), "5");
    assert.equal(got.headers.get("etag"), `"${sha("hello")}"`);
    assert.equal(got.headers.get("cache-control"), "private, no-cache");

    const gone = await send(handler, "DELETE", "/docs/a%20b.txt");
    assert.equal(gone.status, 200);
    assert.deepEqual(await gone.json(), { removed: 1 });
    assert.equal((await send(handler, "GET", "/docs/a%20b.txt")).status, 404);
  });

  it("serves the newest entry of a name and truncates a list", async () => {
    const { handler } = await setup();
    await send(handler, "PUT", "/n", { body: "one" });
    await send(handler, "PUT", "/n", { body: "two" });
    assert.equal(await (await send(handler, "GET", "/n")).text(), "two");
    const list = (await (await send(handler, "GET", "/?limit=1")).json()) as {
      entries: unknown[];
      truncated: boolean;
    };
    assert.equal(list.entries.length, 1);
    assert.equal(list.truncated, true);
  });

  it("answers 404 outside the base path, 405 for other methods and 400 for bad encoding", async () => {
    const { handler } = await setup({ basePath: "/files" });
    assert.equal((await send(handler, "GET", "/other/x")).status, 404);
    assert.equal((await send(handler, "PUT", "/files/x", { body: "x" })).status, 201);
    assert.equal((await send(handler, "GET", "/files/x")).status, 200);
    assert.equal((await send(handler, "PATCH", "/files/x")).status, 405);
    assert.equal((await send(handler, "POST", "/files/x")).status, 405);
    const bad = await send(handler, "GET", "/files/%E0%A4%A");
    assert.equal(bad.status, 400);
    assert.equal((await errorOf(bad)).kind, "invalid_input");
    const slashes = await setup({ basePath: `/files${"/".repeat(50_000)}` });
    assert.equal((await send(slashes.handler, "PUT", "/files/x", { body: "x" })).status, 201);
  });
});

describe("blob routes", () => {
  it("uploads, lists, downloads and removes by hash", async () => {
    const { store, handler } = await setupBlobs();
    const hash = sha("blob");
    const missing = await send(handler, "PUT", `/${hash}`, { body: "blob" });
    assert.equal(missing.status, 201);
    assert.deepEqual(await missing.json(), { hash, size: 4 });
    assert.equal(await store.has(hash), true);

    const list = await send(handler, "GET", `/?prefix=${hash.slice(0, 4)}`);
    assert.deepEqual(await list.json(), { entries: [{ hash }], truncated: false });

    const got = await send(handler, "GET", `/${hash}`);
    assert.equal(await got.text(), "blob");
    assert.equal(got.headers.get("cache-control"), "private, max-age=31536000, immutable");
    assert.equal(got.headers.get("content-type"), "application/octet-stream");
    assert.equal(got.headers.get("content-disposition"), "attachment");

    assert.deepEqual(await (await send(handler, "DELETE", `/${hash}`)).json(), { removed: true });
    assert.equal((await send(handler, "GET", `/${hash}`)).status, 404);
    assert.equal((await send(handler, "GET", "/nothex")).status, 400);
  });

  it("refuses other bytes under a hash and a body without a length", async () => {
    const { store, handler } = await setupBlobs();
    const hash = sha("right");
    const wrong = await send(handler, "PUT", `/${hash}`, { body: "wrong" });
    assert.equal(wrong.status, 422);
    assert.equal((await errorOf(wrong)).kind, "hash_mismatch");
    assert.equal(await store.has(hash), false);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("right"));
        controller.close();
      },
    });
    assert.equal((await send(handler, "PUT", `/${hash}`, { body: stream })).status, 411);
  });
});

describe("a refused caller", () => {
  it("is answered 403 for every operation and nothing is stored or read", async () => {
    for (const refusal of [false, null, undefined]) {
      const { store, files, handler } = await setup({ authorize: () => refusal });
      const seen = await files.put("kept", { name: "k" });
      for (const [method, path] of [
        ["GET", "/k"],
        ["HEAD", "/k"],
        ["GET", "/"],
        ["PUT", "/new"],
        ["DELETE", "/k"],
        ["POST", "/k?upload"],
        ["POST", "/k?complete"],
      ] as const) {
        const body =
          method === "PUT"
            ? "x"
            : path.endsWith("?upload")
              ? JSON.stringify({ hash: sha("x"), size: 1 })
              : path.endsWith("?complete")
                ? JSON.stringify({ token: "x" })
                : undefined;
        const response = await send(handler, method, path, { body });
        assert.equal(response.status, 403, `${method} ${path}`);
        if (method !== "HEAD" && !path.endsWith("?complete"))
          assert.deepEqual(await errorOf(response), { kind: "forbidden", reason: "not_allowed" });
      }
      assert.deepEqual(await names(files), ["k"]);
      assert.equal(await store.has(seen.hash), true);
      assert.equal(await store.has(sha("")), false);
    }
  });

  it("is answered by the authorize function's own kind", async () => {
    const { handler } = await setup({
      authorize: () => {
        throw new StoreError("unauthenticated", "no session");
      },
    });
    const response = await send(handler, "GET", "/x");
    assert.equal(response.status, 401);
    assert.equal((await errorOf(response)).kind, "unauthenticated");
    const crashing = (
      await setup({
        authorize: () => {
          throw new Error("boom /secret/path");
        },
      })
    ).handler;
    const crashed = await send(crashing, "GET", "/x");
    assert.equal(crashed.status, 500);
    assert.deepEqual(await errorOf(crashed), { kind: "internal" });
  });

  it("is told the operation, name, size and type", async () => {
    const seen: unknown[] = [];
    const { handler } = await setup({
      authorize: (call) => {
        seen.push([call.operation, call.name, call.size, call.contentType]);
        return true;
      },
    });
    await send(handler, "PUT", "/a/b", { headers: { "content-type": "text/plain" }, body: "xy" });
    await send(handler, "GET", "/a/b");
    await send(handler, "GET", "/?prefix=a/");
    await send(handler, "DELETE", "/a/b");
    assert.deepEqual(seen, [
      ["put", "a/b", 2, "text/plain"],
      ["get", "a/b", undefined, undefined],
      ["list", "a/", undefined, undefined],
      ["remove", "a/b", undefined, undefined],
    ]);
  });
});

describe("a compressed file", () => {
  it("downloads as its original bytes, with the original's hash and size and no ranges", async () => {
    const { files, handler } = await setup();
    const text = "report line\n".repeat(250);
    await files.put(text, { name: "a/report.txt", contentType: "text/plain", compress: true });
    const entry = await files.latest("a/report.txt");
    assert.equal(entry?.encoding, "gzip");
    const response = await send(handler, "GET", "/a/report.txt", {
      headers: { range: "bytes=0-9" },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/plain");
    assert.equal(response.headers.get("content-length"), String(text.length));
    assert.equal(response.headers.get("accept-ranges"), "none");
    assert.equal(response.headers.get("etag"), `"${sha(text)}"`);
    assert.equal(await response.text(), text);
    const head = await send(handler, "HEAD", "/a/report.txt");
    assert.equal(head.headers.get("content-length"), String(text.length));
  });
});

describe("a name outside the allowed prefix", () => {
  it("is refused for put, get, list and remove", async () => {
    const { files, handler } = await setup({ authorize: () => ({ prefix: "team/" }) });
    await files.put("theirs", { name: "other/x" });
    await files.put("ours", { name: "team/x" });
    const put = await send(handler, "PUT", "/other/new", { body: "no" });
    assert.equal(put.status, 403);
    assert.deepEqual(await errorOf(put), { kind: "forbidden", reason: "outside_prefix" });
    assert.equal((await send(handler, "GET", "/other/x")).status, 403);
    assert.equal((await send(handler, "DELETE", "/other/x")).status, 403);
    assert.equal((await send(handler, "GET", "/?prefix=other/")).status, 403);
    assert.equal((await send(handler, "GET", "/?prefix=")).status, 403);
    assert.deepEqual(await names(files, "other/"), ["other/x"]);

    assert.equal((await send(handler, "PUT", "/team/new", { body: "yes" })).status, 201);
    assert.equal(await (await send(handler, "GET", "/team/x")).text(), "ours");
    const listed = (await (await send(handler, "GET", "/")).json()) as {
      entries: { name: string }[];
    };
    assert.deepEqual(listed.entries.map((e) => e.name).sort(), ["team/new", "team/x"]);
    assert.equal((await send(handler, "DELETE", "/team/x")).status, 200);
  });

  it("applies to the hash text of a blob store", async () => {
    const hash = sha("one");
    const { store, handler } = await setupBlobs({
      authorize: () => ({ prefix: hash.slice(0, 6) }),
    });
    assert.equal((await send(handler, "PUT", `/${sha("two")}`, { body: "two" })).status, 403);
    assert.equal(await store.has(sha("two")), false);
    assert.equal((await send(handler, "PUT", `/${hash}`, { body: "one" })).status, 201);
    assert.equal((await send(handler, "GET", `/?prefix=${sha("two").slice(0, 6)}`)).status, 403);
  });
});

describe("limits", () => {
  it("refuses a declared size over maxSize before reading the body", async () => {
    const { files, handler } = await setup({ authorize: () => ({ maxSize: 4 }) });
    const response = await send(handler, "PUT", "/big", { body: "12345" });
    assert.equal(response.status, 413);
    assert.deepEqual(await errorOf(response), { kind: "invalid_input", reason: "too_large" });
    assert.deepEqual(await names(files), []);
    assert.equal((await send(handler, "PUT", "/ok", { body: "1234" })).status, 201);
  });

  it("stops a streamed body without a length that passes maxSize", async () => {
    const { store, files, handler } = await setup({ authorize: () => ({ maxSize: 4 }) });
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(3));
      },
    });
    const response = await send(handler, "PUT", "/big", { body: stream });
    assert.equal(response.status, 413);
    assert.deepEqual(await names(files), []);
    assert.equal(await store.has(sha(new Uint8Array(6))), false);
  });

  it("caps a blob upload and a direct upload by size", async () => {
    const { handler } = await setupBlobs({ authorize: () => ({ maxSize: 2 }) });
    assert.equal((await send(handler, "PUT", `/${sha("abc")}`, { body: "abc" })).status, 413);
    const up = await direct({ authorize: () => ({ maxSize: 2 }) });
    const response = await send(up.handler, "POST", "/f?upload", {
      body: JSON.stringify({ hash: sha("abc"), size: 3 }),
    });
    assert.equal(response.status, 413);
  });

  it("refuses a missing or unlisted type", async () => {
    const { files, handler } = await setup({
      authorize: () => ({ contentTypes: ["image/*", "text/plain"] }),
    });
    const wrong = await send(handler, "PUT", "/a", {
      headers: { "content-type": "application/zip" },
      body: "x",
    });
    assert.equal(wrong.status, 415);
    assert.deepEqual(await errorOf(wrong), { kind: "invalid_input", reason: "type_not_allowed" });
    assert.equal((await send(handler, "PUT", "/b", { body: "x" })).status, 415);
    assert.deepEqual(await names(files), []);
    for (const type of ["image/png", "Text/Plain; charset=utf-8"])
      assert.equal(
        (await send(handler, "PUT", "/c", { headers: { "content-type": type }, body: "x" })).status,
        201,
      );
  });
});

describe("origins", () => {
  const cross = { origin: "https://evil.test" };

  it("refuses changes from another origin and allows the same or a listed one", async () => {
    const { files, handler } = await setup({ origins: ["https://friend.test"] });
    for (const [method, path, body] of [
      ["PUT", "/x", "x"],
      ["DELETE", "/x", undefined],
      ["POST", "/x?upload", "{}"],
    ] as const) {
      const response = await send(handler, method, path, { headers: cross, body });
      assert.equal(response.status, 403, method);
      assert.deepEqual(await errorOf(response), { kind: "forbidden", reason: "cross_origin" });
      assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
    assert.deepEqual(await names(files), []);
    assert.equal(
      (await send(handler, "PUT", "/x", { headers: { origin: ORIGIN }, body: "x" })).status,
      201,
    );
    const friend = await send(handler, "PUT", "/y", {
      headers: { origin: "https://friend.test" },
      body: "y",
    });
    assert.equal(friend.status, 201);
    assert.equal(friend.headers.get("access-control-allow-origin"), "https://friend.test");
    assert.equal(
      (await send(handler, "DELETE", "/y", { headers: { origin: "https://friend.test" } })).status,
      200,
    );
  });

  it("refuses a cross-site fetch without an Origin and lets a plain client through", async () => {
    const { handler } = await setup();
    for (const site of ["cross-site", "same-site"])
      assert.equal(
        (await send(handler, "PUT", "/x", { headers: { "sec-fetch-site": site }, body: "x" }))
          .status,
        403,
      );
    assert.equal(
      (
        await send(handler, "PUT", "/x", {
          headers: { "sec-fetch-site": "same-origin" },
          body: "x",
        })
      ).status,
      201,
    );
    assert.equal((await send(handler, "PUT", "/z", { body: "z" })).status, 201);
  });

  it("gives CORS headers to listed origins only", async () => {
    const { handler } = await setup({ origins: ["https://friend.test"] });
    await send(handler, "PUT", "/x", { body: "x" });
    const foreign = await send(handler, "GET", "/x", { headers: cross });
    assert.equal(foreign.status, 200);
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
    const friend = await send(handler, "GET", "/x", { headers: { origin: "https://friend.test" } });
    assert.equal(friend.headers.get("access-control-allow-origin"), "https://friend.test");
    const preflight = await send(handler, "OPTIONS", "/x", {
      headers: { origin: "https://friend.test", "access-control-request-method": "PUT" },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /PUT/);
    assert.equal((await send(handler, "OPTIONS", "/x", { headers: cross })).status, 405);
  });
});

describe("downloads", () => {
  it("send an attachment, no sniffing and a sandbox", async () => {
    const { handler } = await setup();
    await send(handler, "PUT", "/site/page é.html", {
      headers: { "content-type": "text/html" },
      body: "<script>1</script>",
    });
    const response = await send(handler, "GET", "/site/page%20%C3%A9.html");
    assert.match(
      response.headers.get("content-disposition") ?? "",
      /^attachment; filename="page _\.html"; filename\*=UTF-8''page%20%C3%A9\.html$/,
    );
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("content-security-policy"), "sandbox");
    assert.equal(response.headers.get("accept-ranges"), "bytes");
    await response.arrayBuffer();
    const inline = (await setup({ disposition: "inline" })).handler;
    await send(inline, "PUT", "/p.html", { body: "x" });
    const shown = await send(inline, "GET", "/p.html");
    assert.match(shown.headers.get("content-disposition") ?? "", /^inline/);
    assert.equal(shown.headers.get("x-content-type-options"), "nosniff");
    assert.equal(shown.headers.get("content-security-policy"), "sandbox");
  });

  it("answers HEAD with the headers and no body", async () => {
    const { handler } = await setup();
    await send(handler, "PUT", "/h", { body: "12345" });
    const head = await send(handler, "HEAD", "/h");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "5");
    assert.equal(head.headers.get("etag"), `"${sha("12345")}"`);
    assert.equal(await head.text(), "");
    assert.equal((await send(handler, "HEAD", "/none")).status, 404);
  });

  it("answers 304 to If-None-Match", async () => {
    const { handler } = await setup();
    await send(handler, "PUT", "/h", { body: "12345" });
    const etag = `"${sha("12345")}"`;
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
      const response = await send(handler, "GET", "/h", { headers: { "if-none-match": header } });
      assert.equal(response.status, 304, header);
      assert.equal(await response.text(), "");
    }
    assert.equal(
      (await send(handler, "GET", "/h", { headers: { "if-none-match": '"x"' } })).status,
      200,
    );
  });

  it("honours a single range, If-Range, multiple ranges and an unsatisfiable one", async () => {
    const { handler } = await setup();
    await send(handler, "PUT", "/r", { body: "0123456789" });
    const etag = `"${sha("0123456789")}"`;
    const ranged = (range: string, extra: Record<string, string> = {}) =>
      send(handler, "GET", "/r", { headers: { range, ...extra } });

    const part = await ranged("bytes=2-4");
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 2-4/10");
    assert.equal(part.headers.get("content-length"), "3");
    assert.equal(await part.text(), "234");
    assert.equal(await (await ranged("bytes=7-")).text(), "789");
    assert.equal(await (await ranged("bytes=-2")).text(), "89");
    assert.equal(await (await ranged("bytes=8-99")).text(), "89");
    assert.equal(await (await ranged("bytes=1-2", { "if-range": etag })).text(), "12");

    const whole = await ranged("bytes=1-2", { "if-range": '"other"' });
    assert.equal(whole.status, 200);
    assert.equal(await whole.text(), "0123456789");
    const multi = await ranged("bytes=0-1,4-5");
    assert.equal(multi.status, 200);
    assert.equal(await multi.text(), "0123456789");

    const none = await ranged("bytes=10-");
    assert.equal(none.status, 416);
    assert.equal(none.headers.get("content-range"), "bytes */10");
    assert.equal((await ranged("bytes=-0")).status, 416);
  });

  it("serves ranges of a blob store too", async () => {
    const { handler } = await setupBlobs();
    const hash = sha("abcdef");
    await send(handler, "PUT", `/${hash}`, { body: "abcdef" });
    const part = await send(handler, "GET", `/${hash}`, { headers: { range: "bytes=1-3" } });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), "bcd");
  });
});

describe("error bodies", () => {
  it("carry only the kind and reason, never a message or detail", async () => {
    const leak = new StoreError(
      "unavailable",
      "failed at /secret/path in bucket my-private-bucket",
      {
        details: { path: "/secret/path", bucket: "my-private-bucket" },
      },
    );
    const kinds = [
      "unavailable",
      "credential_failed",
      "unauthenticated",
      "forbidden",
      "expired",
      "unsupported",
      "unknown_scheme",
    ] as const;
    const expected = [503, 502, 502, 502, 502, 501, 500];
    const reported: unknown[] = [];
    for (const [index, kind] of kinds.entries()) {
      const { store, handler } = await setup({ onError: (e) => reported.push(e) });
      const failing = new StoreError(kind, leak.message, { details: leak.details });
      store.getStream = async () => {
        throw failing;
      };
      await send(handler, "PUT", "/x", { body: "x" });
      const response = await send(handler, "GET", "/x");
      assert.equal(response.status, expected[index], kind);
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), { error: { kind } });
      assert.doesNotMatch(text, /secret|bucket|path/);
      assert.ok(reported.includes(failing));
    }
  });

  it("answers an unexpected error as 500 internal and tells onError", async () => {
    const reported: unknown[] = [];
    const { store, handler } = await setup({ onError: (e) => reported.push(e) });
    const crash = new Error("disk /secret/path");
    store.getStream = async () => {
      throw crash;
    };
    await send(handler, "PUT", "/x", { body: "x" });
    const response = await send(handler, "GET", "/x");
    assert.equal(response.status, 500);
    assert.equal(await response.text(), '{"error":{"kind":"internal"}}');
    assert.deepEqual(reported, [crash]);
  });
});

describe("direct uploads", () => {
  const start = (
    up: Awaited<ReturnType<typeof direct>>,
    name: string,
    bytes: string,
    extra: Record<string, unknown> = {},
  ) =>
    send(up.handler, "POST", `/${name}?upload`, {
      body: JSON.stringify({ hash: sha(bytes), size: bytes.length, ...extra }),
    });
  const complete = (up: Awaited<ReturnType<typeof direct>>, name: string, token: string) =>
    send(up.handler, "POST", `/${name}?complete`, { body: JSON.stringify({ token }) });

  it("records the entry only after the stored bytes check out", async () => {
    const up = await direct();
    const started = await start(up, "big/file.bin", "payload", {
      contentType: "application/x-test",
    });
    assert.equal(started.status, 200);
    const { link, token } = (await started.json()) as {
      link: { url: string; method: string; headers: Record<string, string>; expiresAt: string };
      token: string;
    };
    assert.equal(link.url, `https://bucket.test/${sha("payload")}`);
    assert.equal(link.method, "PUT");
    assert.ok(Date.parse(link.expiresAt) > Date.now());
    assert.deepEqual(await names(up.files), []);

    await up.browser(sha("payload"), new TextEncoder().encode("payload"));
    const done = await complete(up, "big/file.bin", token);
    assert.equal(done.status, 201);
    const entry = (await done.json()) as {
      name: string;
      hash: string;
      size: number;
      contentType: string;
    };
    assert.deepEqual(
      [entry.name, entry.hash, entry.size, entry.contentType],
      ["big/file.bin", sha("payload"), 7, "application/x-test"],
    );
    assert.deepEqual(await names(up.files), ["big/file.bin"]);
    assert.equal(await (await send(up.handler, "GET", "/big/file.bin")).text(), "payload");
    assert.deepEqual(up.calls, ["put", "put", "get"]);
  });

  it("refuses a forged or foreign token", async () => {
    const up = await direct();
    const started = await start(up, "a", "payload");
    const { token } = (await started.json()) as { token: string };
    await up.browser(sha("payload"), new TextEncoder().encode("payload"));

    const [payload, mac] = token.split(".") as [string, string];
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    const forged = btoa(JSON.stringify({ ...claims, s: 1 })).replace(/=+$/, "");
    for (const bad of [`${forged}.${mac}`, `${payload}.${mac.slice(1)}A`, payload, "x.y", ""]) {
      const response = await complete(up, "a", bad);
      assert.equal(response.status, 403, bad);
      assert.deepEqual(await errorOf(response), { kind: "forbidden", reason: "bad_token" });
    }
    const other = await complete(up, "b", token);
    assert.equal(other.status, 403);
    assert.deepEqual(await errorOf(other), { kind: "forbidden", reason: "bad_token" });
    const otherSecret = await direct({ uploadSecret: "t".repeat(40) });
    assert.equal((await complete(otherSecret, "a", token)).status, 403);
    assert.deepEqual(await names(up.files), []);
  });

  it("refuses a name too long for the store before handing out a link", async () => {
    const up = await direct();
    const long = Array.from({ length: 5 }, () => "a".repeat(200)).join("/");
    const response = await start(up, long, "payload");
    assert.equal(response.status, 400);
    assert.deepEqual(await errorOf(response), { kind: "invalid_input", reason: "too_long" });
    assert.deepEqual(up.calls, ["put"]);
    assert.deepEqual(await names(up.files), []);
  });

  it("refuses an expired token", async () => {
    const up = await direct({ uploadExpiresInS: 1 });
    const { token } = (await (await start(up, "a", "payload")).json()) as { token: string };
    const realNow = Date.now;
    Date.now = () => realNow() + 2 * 3_600_000;
    try {
      const response = await complete(up, "a", token);
      assert.equal(response.status, 403);
      assert.equal((await errorOf(response)).reason, "bad_token");
    } finally {
      Date.now = realNow;
    }
  });

  it("answers 404 when nothing was uploaded", async () => {
    const up = await direct();
    const { token } = (await (await start(up, "a", "payload")).json()) as { token: string };
    const response = await complete(up, "a", token);
    assert.equal(response.status, 404);
    assert.equal((await errorOf(response)).kind, "not_found");
    assert.deepEqual(await names(up.files), []);
  });

  it("removes the blob and answers 422 when other bytes were stored under the hash", async () => {
    const up = await direct();
    const { token } = (await (await start(up, "a", "payload")).json()) as { token: string };
    await up.browser(sha("payload"), new TextEncoder().encode("evil!!"));
    const response = await complete(up, "a", token);
    assert.equal(response.status, 422);
    assert.equal((await errorOf(response)).kind, "hash_mismatch");
    assert.equal(await up.store.has(sha("payload")), false);
    assert.deepEqual(await names(up.files), []);

    const second = await start(up, "a", "payload");
    const again = (await second.json()) as { token: string };
    await up.browser(sha("payload"), new TextEncoder().encode("sevenxx"));
    assert.equal((await complete(up, "a", again.token)).status, 422);
    assert.equal(await up.store.has(sha("payload")), false);
  });

  it("keeps a valid blob of another size and a blob entries point at", async () => {
    const up = await direct({
      authorize: ({ operation, name }) => (name.startsWith("eve/") ? operation === "put" : true),
    });
    const { token } = (await (await start(up, "eve/x", "payload", { size: 1 })).json()) as {
      token: string;
    };
    assert.equal(
      (await send(up.handler, "PUT", "/ada/report.txt", { body: "payload" })).status,
      201,
    );
    const response = await complete(up, "eve/x", token);
    assert.equal(response.status, 422);
    assert.equal((await errorOf(response)).kind, "hash_mismatch");
    assert.equal(await up.store.has(sha("payload")), true);
    assert.equal(await (await send(up.handler, "GET", "/ada/report.txt")).text(), "payload");

    const second = (await (await start(up, "eve/y", "other!")).json()) as { token: string };
    assert.equal((await send(up.handler, "PUT", "/ada/b.txt", { body: "other!" })).status, 201);
    await up.browser(sha("other!"), new TextEncoder().encode("evil!!"));
    assert.equal((await complete(up, "eve/y", second.token)).status, 422);
    assert.equal(await up.store.has(sha("other!")), true);
    assert.deepEqual(await names(up.files, "eve/"), []);
  });

  it("answers 501 when the store has no link, no secret is set or the blob is held", async () => {
    const plain = await setup({ uploadSecret: secret });
    const none = await send(plain.handler, "POST", "/a?upload", {
      body: JSON.stringify({ hash: sha("x"), size: 1 }),
    });
    assert.equal(none.status, 501);
    assert.equal((await errorOf(none)).kind, "unsupported");

    const unsigned = await direct({ uploadSecret: undefined });
    assert.equal((await start(unsigned, "a", "payload")).status, 501);

    const up = await direct();
    await up.store.put("payload");
    const held = await start(up, "a", "payload");
    assert.equal(held.status, 501);
    assert.equal((await errorOf(held)).reason, "already_stored");
  });

  it("checks authorize, the prefix and the type at both steps", async () => {
    const up = await direct({ authorize: () => ({ prefix: "ok/", contentTypes: ["text/plain"] }) });
    assert.equal((await start(up, "no/a", "payload", { contentType: "text/plain" })).status, 403);
    assert.equal((await start(up, "ok/a", "payload", { contentType: "image/png" })).status, 415);
    assert.equal((await start(up, "ok/a", "payload")).status, 415);
    assert.equal((await start(up, "ok/a", "payload", { contentType: "text/plain" })).status, 200);
    assert.equal((await send(up.handler, "POST", "/ok/a?upload", { body: "nope" })).status, 400);
  });

  it("asks authorize again on completion with a valid token", async () => {
    let grant: unknown = { prefix: "ok/", contentTypes: ["text/plain"] };
    const up = await direct({ authorize: () => grant as boolean });
    const started = await start(up, "ok/a", "payload", { contentType: "text/plain" });
    assert.equal(started.status, 200);
    const { token } = (await started.json()) as { token: string };
    await up.browser(sha("payload"), new TextEncoder().encode("payload"));

    for (const [changed, status, reason] of [
      [false, 403, "not_allowed"],
      [{ prefix: "other/" }, 403, "outside_prefix"],
      [{ prefix: "ok/", contentTypes: ["image/png"] }, 415, undefined],
      [{ prefix: "ok/", maxSize: 3 }, 413, undefined],
    ] as const) {
      grant = changed;
      const response = await complete(up, "ok/a", token);
      assert.equal(response.status, status, JSON.stringify(changed));
      if (reason) assert.equal((await errorOf(response)).reason, reason);
      assert.deepEqual(await names(up.files), []);
    }

    grant = { prefix: "ok/", contentTypes: ["text/plain"] };
    assert.equal((await complete(up, "ok/a", token)).status, 201);
    assert.deepEqual(await names(up.files), ["ok/a"]);
  });

  it("works on a blob store, answering the hash and size", async () => {
    const backends: StoreBackend[] = [];
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter({
      scheme: "memory",
      async open(uri, context) {
        const backend = await memoryAdapter.open(uri, context);
        backends.push(backend);
        return {
          ...backend,
          async uploadLink(_hash, { size, expiresInS }) {
            return {
              url: "https://bucket.test/x",
              method: "PUT" as const,
              headers: {},
              expiresAt: new Date(Date.now() + size + expiresInS * 1000),
              expiresInS,
            };
          },
        };
      },
    });
    const store = await registry.open("memory:");
    const handler = serveStore(store, { authorize: allowAll, uploadSecret: secret });
    const hash = sha("payload");
    const started = await send(handler, "POST", `/${hash}?upload`, {
      body: JSON.stringify({ size: 7 }),
    });
    assert.equal(started.status, 200);
    const { token } = (await started.json()) as { token: string };
    await backends[0]?.put?.(hash, new TextEncoder().encode("payload"));
    const done = await send(handler, "POST", `/${hash}?complete`, {
      body: JSON.stringify({ token }),
    });
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { hash, size: 7 });

    const other = sha("other!!");
    const { token: second } = (await (
      await send(handler, "POST", `/${other}?upload`, { body: JSON.stringify({ size: 7 }) })
    ).json()) as { token: string };
    await backends[0]?.put?.(other, new TextEncoder().encode("evil!!!"));
    assert.equal(
      (
        await send(handler, "POST", `/${other}?complete`, {
          body: JSON.stringify({ token: second }),
        })
      ).status,
      422,
    );
    assert.equal(await store.has(other), false);
  });
});
