# Serve files over HTTP

`serveStore(target, options)` turns a store, or the files of `openFiles`, into one function from a web `Request` to a `Response`. It answers download (`GET`, `HEAD`), list, upload (`PUT`) and remove (`DELETE`) under a base path, and every call is refused until your `authorize` function allows it. That function sees the operation, the name (the hash for a plain store), the request, and for an upload its declared size and type. It returns `true`, or a grant that limits names to a `prefix`, uploads to `maxSize` bytes and uploads to `contentTypes`, or a refusal. A change from another origin is refused unless `origins` lists it, and a download is an attachment unless you pass `disposition`, so a stored web page cannot run on your origin. An error answer holds only the error kind and, for some, a short reason, never a credential, a bucket name or a local path. Every option and status is in the [reference](../reference/servestore.md).

All four programs below build the same handler over a `memory` store, let the caller `ada` write `text/*` files of at most 1000 bytes under `reports/`, and then call it as the host does.

## Next.js

A route module in the App Router exports one function per method. Next.js calls them with a web `Request`; the program calls them the same way, because Next.js itself is not installed here. Put the handler in `app/files/[...path]/route.ts`.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory://serve-next"));

const handler = serveStore(files, {
  basePath: "/files",
  authorize: (call) =>
    call.request.headers.get("x-user") === "ada" && {
      prefix: "reports/",
      maxSize: 1000,
      contentTypes: ["text/*"],
    },
});

// app/files/[...path]/route.ts
export const GET = handler;
export const HEAD = handler;
export const PUT = handler;
export const POST = handler;
export const DELETE = handler;

const ada = { "x-user": "ada", "content-type": "text/plain", "content-length": "5" };
const upload = (name: string, headers: Record<string, string>) =>
  PUT(new Request(`http://localhost/files/${name}`, { method: "PUT", headers, body: "hello" }));

console.log((await upload("reports/a.txt", ada)).status); // 201
console.log((await upload("reports/b.txt", { ...ada, "x-user": "eve" })).status); // 403

const outside = await upload("private/a.txt", ada);
console.log(outside.status, JSON.stringify(await outside.json())); // 403 {"error":{"kind":"forbidden","reason":"outside_prefix"}}
```

The name `private/a.txt` is outside the grant's prefix, so the call fails `forbidden` with the reason `outside_prefix`, and `eve` is refused by `authorize`.

## Hono

Hono hands the web `Request` to the handler as `c.req.raw`.

```ts
import { Hono } from "hono";
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory://serve-hono"));

const handler = serveStore(files, {
  basePath: "/files",
  authorize: (call) =>
    call.request.headers.get("x-user") === "ada" && {
      prefix: "reports/",
      maxSize: 1000,
      contentTypes: ["text/*"],
    },
});

const app = new Hono();
app.all("/files/*", (c) => handler(c.req.raw));

const ada = { "x-user": "ada", "content-type": "text/plain" };
const big = await app.request("/files/reports/big.txt", {
  method: "PUT",
  headers: { ...ada, "content-length": "5000" },
  body: "x".repeat(5000),
});
console.log(big.status, JSON.stringify(await big.json())); // 413 {"error":{"kind":"invalid_input","reason":"too_large"}}

const html = await app.request("/files/reports/page.html", {
  method: "PUT",
  headers: { ...ada, "content-type": "text/html" },
  body: "<h1>hi</h1>",
});
console.log(html.status); // 201

const first = await app.request("/files/reports/page.html", { headers: ada });
const etag = first.headers.get("etag") ?? "";
console.log(first.status, first.headers.get("content-disposition")); // 200 attachment; filename="page.html"; filename*=UTF-8''page.html

const again = await app.request("/files/reports/page.html", {
  headers: { ...ada, "if-none-match": etag },
});
console.log(again.status); // 304
```

The upload of 5000 bytes is refused with 413 before the body is read, from its declared length. The page is stored as `text/html` and sent back as an attachment, with its `ETag`, which is the file's hash. A later request with `If-None-Match` set to that tag gets 304 and no body.

## Express

Express speaks Node's request and response, so a small bridge turns one into a web `Request` and writes the `Response` back. Mount the bridge before any body parser: `express.json()` and `express.raw()` read the body, and the handler needs it unread to stream it. Express 5 names a wildcard in a path, as in `/files/*splat`.

```ts
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import express from "express";
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory://serve-express"));

const handler = serveStore(files, {
  basePath: "/files",
  authorize: (call) =>
    call.request.headers.get("x-user") === "ada" && {
      prefix: "reports/",
      maxSize: 1000,
      contentTypes: ["text/*"],
    },
});

async function bridge(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined) headers.append(name, item);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const response = await handler(
    new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
      duplex: "half",
    } as RequestInit),
  );
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body as ReadableStream<Uint8Array>).pipe(res);
  else res.end();
}

// Mount it before any body parser: express.json() or express.raw() would read the body first.
const app = express();
app.all("/files/*splat", (req, res, next) => {
  bridge(req, res).catch(next);
});

const server = app.listen(0);
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/files`;
const ada = { "x-user": "ada", "content-type": "text/plain" };

const put = await fetch(`${base}/reports/digits.txt`, {
  method: "PUT",
  headers: ada,
  body: "0123456789",
});
console.log(put.status); // 201

const part = await fetch(`${base}/reports/digits.txt`, { headers: { ...ada, range: "bytes=2-5" } });
console.log(part.status, part.headers.get("content-range"), await part.text()); // 206 bytes 2-5/10 2345

console.log(part.headers.get("content-disposition")); // attachment; filename="digits.txt"; filename*=UTF-8''digits.txt

server.close();
server.closeAllConnections();
```

A `Range` request answers 206 with the `Content-Range` of the bytes it holds. Range works on stores whose backend can read part of a blob, which the built-in stores can.

## Cloudflare Workers

A Worker exports an object with a `fetch` method, so the handler fits as it is. Import from `@clockgrove/grovestore`: the package's `workerd` condition picks the core, which has no local files. There a file is held in memory while it is stored, so `maxSize` also caps the memory an upload can take; set it.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory://serve-workers"));

const handler = serveStore(files, {
  basePath: "/files",
  authorize: (call) =>
    call.request.headers.get("x-user") === "ada" && {
      prefix: "reports/",
      maxSize: 1000,
      contentTypes: ["text/*"],
    },
});

const worker = { fetch: (request: Request) => handler(request) };
export default worker;

const ada = { "x-user": "ada", "content-length": "5" };
const png = await worker.fetch(
  new Request("http://localhost/files/reports/logo.png", {
    method: "PUT",
    headers: { ...ada, "content-type": "image/png" },
    body: "hello",
  }),
);
console.log(png.status, JSON.stringify(await png.json())); // 415 {"error":{"kind":"invalid_input","reason":"type_not_allowed"}}

const note = await worker.fetch(
  new Request("http://localhost/files/reports/note.txt", {
    method: "PUT",
    headers: { ...ada, "content-type": "text/plain" },
    body: "hello",
  }),
);
console.log(note.status); // 201
```

`image/png` is not in the grant's `contentTypes`, so the upload fails 415 before the body is read.

## Send a large file straight to the bucket

A file that passes through your server is limited by its time and memory. On an `s3` store a browser can instead send the bytes to the bucket and tell the server when it is done. Set `uploadSecret` (at least 32 bytes) so the server can sign a completion token. The page then makes three calls:

1. `POST <path>?upload` with the JSON `{ "hash", "size", "contentType" }`. The `authorize` function is asked about a `put` with that size and type. The answer holds `link` (`url`, `method`, `headers`, `expiresAt`) and a `token`.
2. `PUT` the file to `link.url` with exactly `link.headers`, as in [Let a browser upload a blob](let-a-browser-upload-a-blob.md).
3. `POST <path>?complete` with `{ "token" }`. The server asks `authorize` again, checks the stored size, reads the blob to check its hash, and only then adds the entry to the files. A blob with the wrong size or hash fails the call 422 `hash_mismatch`, and no entry is made. The blob is removed only when its bytes fail their own hash and no entry points at it; a valid blob of another size, or one an existing entry references, is kept.

The program plays the page. The status 501 `unsupported` means the store cannot take a direct upload (it has no `uploadLink`, no `uploadSecret` is set, or the blob is already held): send the file through the server with `PUT` instead.

```ts
import { createHash, randomBytes } from "node:crypto";
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [fromEnvironment] },
);

const handler = serveStore(openFiles(store), {
  basePath: "/files",
  // Keep one secret in your configuration so a token from one instance is good on another.
  uploadSecret: randomBytes(32),
  authorize: (call) =>
    call.request.headers.get("x-user") === "ada" && { prefix: "reports/", maxSize: 10_000_000 },
});

const bytes = new TextEncoder().encode("a recording made in the browser");
const hash = createHash("sha256").update(bytes).digest("hex");
const url = "http://localhost/files/reports/recording.txt";
const ada = { "x-user": "ada", "content-type": "application/json" };

// 1. The page asks for a link, naming the hash and size it will send.
const started = await handler(
  new Request(`${url}?upload`, {
    method: "POST",
    headers: ada,
    body: JSON.stringify({ hash, size: bytes.byteLength, contentType: "text/plain" }),
  }),
);
console.log(started.status); // 200
const { link, token } = (await started.json()) as {
  link: { url: string; method: string; headers: Record<string, string> };
  token: string;
};

// 2. The page sends the bytes straight to the bucket.
const sent = await fetch(link.url, { method: link.method, headers: link.headers, body: bytes });
console.log(sent.status); // 200

// 3. The page reports it finished; the server checks size and hash, then keeps the entry.
const completed = await handler(
  new Request(`${url}?complete`, { method: "POST", headers: ada, body: JSON.stringify({ token }) }),
);
console.log(completed.status); // 201

const read = await handler(new Request(url, { headers: ada }));
console.log(await read.text()); // a recording made in the browser
```
