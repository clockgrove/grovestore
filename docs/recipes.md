# Recipes

Task-sized examples. Each one is a complete program in TypeScript: save it as `recipe.mts` and run `node recipe.mts` (Node runs TypeScript directly). The `s3://` recipes need the AWS SDK peer dependencies and the `R2_*` environment variables from [Move from a folder to a bucket](../README.md#move-from-a-folder-to-a-bucket).

For names, reference counts, erasing a person's files, search chunks and imports kept in your app's own database, see [Recipes for your app's database](app-database.md).

- [Copy every blob to another store](#copy-every-blob-to-another-store)
- [Bring in a bucket's files by name](#bring-in-a-buckets-files-by-name)
- [Sweep blobs no record uses](#sweep-blobs-no-record-uses)
- [Erase a person's file for good](#erase-a-persons-file-for-good)
- [Fall back to a copy](#fall-back-to-a-copy)
- [Read through a local cache](#read-through-a-local-cache)
- [Keep large blobs in another store](#keep-large-blobs-in-another-store)
- [Accept an upload that names its hash](#accept-an-upload-that-names-its-hash)
- [Pass a blob between tools](#pass-a-blob-between-tools)
- [Let a browser upload a blob](#let-a-browser-upload-a-blob)
- [Serve files over HTTP](#serve-files-over-http)
- [Upload and show files from a browser](#upload-and-show-files-from-a-browser)
- [Read from a CDN](#read-from-a-cdn)
- [Serve blobs through a CDN](#serve-blobs-through-a-cdn)
- [Show what a scoped key permits](#show-what-a-scoped-key-permits)
- [Find what changed since the last pass](#find-what-changed-since-the-last-pass)
- [Collect what several subagents saved under one name](#collect-what-several-subagents-saved-under-one-name)
- [Download a set of files as one ZIP](#download-a-set-of-files-as-one-zip)
- [Read an uploaded ZIP in as files](#read-an-uploaded-zip-in-as-files)
- [Read part of a blob](#read-part-of-a-blob)
- [Show transfer progress](#show-transfer-progress)
- [Put a deadline on a call](#put-a-deadline-on-a-call)
- [React when files change](#react-when-files-change)
- [Test your error handling](#test-your-error-handling)
- [Give an agent a store](#give-an-agent-a-store)
- [Check your own S3 endpoint](#check-your-own-s3-endpoint)

## Copy every blob to another store

Mirror a local folder into a bucket. Each blob streams from one store to the other with no temporary file, so memory stays flat for large blobs and nothing is written to disk. `hasMany` asks the target about every hash in the listing and finds the missing blobs, `runMany` copies them several at a time (eight by default), and `stat` gives `putStream` the size without reading the blob. Both ends verify the hash. To show progress against a total, sum the `size` of each `listEntries()` entry first, where the store offers it.

```ts
import { pathToFileURL } from "node:url";
import { hasMany, openBlobStore, runMany } from "@clockgrove/grovestore";
import type { BlobStore, CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    return id && secret ? { kind: "key", id, secret } : undefined;
  },
};

async function* missingFrom(target: BlobStore, hashes: AsyncIterable<string>) {
  for await (const found of hasMany(target, hashes)) {
    if (!found.ok) throw found.error;
    if (!found.value) yield found.input as string;
  }
}

async function copyAll(source: BlobStore, target: BlobStore): Promise<number> {
  if (!source.list) throw new Error(`${source.uri} cannot list its blobs`);
  let copied = 0;
  for await (const result of runMany(
    missingFrom(target, source.list()),
    async (hash, { signal }) => {
      const { size } = await source.stat(hash, { signal });
      await target.putStream(hash, await source.getStream(hash, { signal }), { size, signal });
    },
  )) {
    if (!result.ok) throw result.error;
    copied++;
  }
  return copied;
}

const local = await openBlobStore(pathToFileURL("media").href);
for (const text of ["one", "two", "three"]) await local.put(text);

const bucket = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [fromEnvironment] },
);
console.log(await copyAll(local, bucket)); // 3
console.log(await copyAll(local, bucket)); // 0
```

For small blobs, `await target.put(await source.get(hash))` is the in-memory version.

## Bring in a bucket's files by name

An app that already keeps files in a bucket or folder can move to GroveStore without uploading them again. `importOriginals` reads each file once to hash it, copies it inside the store, and makes an entry named after its key. This program does it on a `file:` store; on a bucket the same calls work with `s3://`, `az://` or `gs://`. Costs: [Bring in files already in the bucket](concepts.md#bring-in-files-already-in-the-bucket).

```ts
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "grovestore-"));
await mkdir(join(root, "photos"));
await writeFile(join(root, "photos", "a.txt"), "first");
await writeFile(join(root, "photos", "b.txt"), "second");

const store = await openBlobStore(`file://${root}`);
const files = openFiles(store);

const plan = await Array.fromAsync(files.importOriginals({ prefix: "photos/", dryRun: true }));
console.log(plan.map((finding) => `${finding.kind} ${finding.key}`).join(", ")); // planned photos/a.txt, planned photos/b.txt
console.log((await Array.fromAsync(files.find({ prefix: "photos/" }))).length); // 0

const findings = await Array.fromAsync(files.importOriginals({ prefix: "photos/" }));
console.log(findings.map((finding) => finding.kind).join(", ")); // imported, imported

for await (const entry of files.find({ prefix: "photos/" })) {
  const original = await readFile(join(root, entry.name as string));
  const stored = await store.blob(entry.hash).bytes();
  if (Buffer.from(original).equals(Buffer.from(stored))) await rm(join(root, entry.name as string));
}
console.log((await readdir(join(root, "photos"))).length); // 0
```

Check each entry before removing its original: the program reads the blob back by its hash (the store verifies it) and compares it with the original, then removes that original only when they match. A bucket's originals are never removed by GroveStore: after the same check, delete the checked keys with the provider's own tools or SDK.

Once named, a file is stored under its hash (`sha256/<hash>` under the store's prefix), so after the originals are removed it is no longer at its old key for any tool that reads the bucket directly: CDN paths, other apps, the console. Read it by name through `openFiles`.

A rerun after an interruption skips the files that finished (`skipped`, with the entry's id). A `changed` or `failed` file was not named; run again to retry it.

## Sweep blobs no record uses

Remove the blobs your records no longer name, without racing an upload. `listEntries()` goes straight into an async generator that drops every referenced hash, and `removeMany` removes the rest several at a time. The `notWrittenAfter` condition keeps any blob written after the cutoff, so an upload that lands between the listing and the delete survives. Each result says whether the blob was removed or kept.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore, removeMany } from "@clockgrove/grovestore";
import type { StoreEntry } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = await openBlobStore(pathToFileURL(dir).href);
if (!store.listEntries || !store.removeIf) throw new Error(`${store.uri} cannot be swept`);

const kept = await store.put("still referenced");
const orphan = await store.put("orphan");
await store.put("abandoned");
const referenced = new Set([kept]); // from the app's database

const graceMs = 0; // in production, longer than the slowest upload: a day, say
const cutoff = Date.now() - graceMs;
await new Promise((resolve) => setTimeout(resolve, 50));
// An upload reuses the orphan before its record is saved; refresh makes its write time current.
await store.put("orphan", { refresh: true });

async function* unreferenced(entries: AsyncIterable<StoreEntry>) {
  for await (const { hash } of entries) if (!referenced.has(hash)) yield hash;
}

const removed: string[] = [];
for await (const result of removeMany(store, unreferenced(store.listEntries()), {
  condition: { notWrittenAfter: cutoff },
})) {
  if (!result.ok) throw result.error;
  if (result.value.status === "removed") removed.push(result.input as string);
}
console.log(removed.length, removed.includes(orphan)); // 1 false
console.log(await store.has(kept)); // true
```

A failed removal comes back as a result with `ok: false` and does not stop the sweep; pass `stopOnError: true` to stop at the first one. To cap a sweep's time, pass `signal: AbortSignal.timeout(ms)`.

## Erase a person's file for good

Erase every entry stored under a person's file name, then name what still holds the bytes. The steps, the checks and what each store can promise are on the [erasure](erasure.md) page; this program is its steps 2 to 4 for one name. `keepWrittenWithinMs: 0` is safe only when no `put` of the same bytes can be in flight ([step 3](erasure.md#steps)).

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);
await files.put("ana's scan, first draft", { name: "ana/scan.pdf" });
await files.put("ana's scan", { name: "ana/scan.pdf" });
await files.put("ana's scan", { name: "team/scan.pdf" }); // the same bytes under another name

const left = new Set<string>();
for (const entry of await Array.fromAsync(files.byName("ana/scan.pdf"))) {
  const { fileDeleted } = await files.erase(entry.id, { keepWrittenWithinMs: 0 });
  if (!fileDeleted) left.add(entry.hash);
}
for (const hash of left) {
  const users = await Array.fromAsync(files.withHash(hash));
  console.log(users.map((ref) => ref.name)); // [ 'team/scan.pdf' ]
}
```

A hash left here is [shared bytes](erasure.md#shared-bytes): erase those entries too to erase it for everyone. Then close upload links, check the reads fail and look outside the store, as the page's steps 6 to 8 say.

## Fall back to a copy

Read from a main store and, when it lacks a blob or cannot be reached, from a copy. A read is checked against its hash in every store, so a damaged copy is skipped and never served. With the default `write: "all"` a write goes to both stores and fails when one fails; `write: "first"` writes to the main store, then tries the copy and ignores its failure. [Copy every blob to another store](#copy-every-blob-to-another-store) fills a copy that is behind. Entries are listed from the main store: a copy can lag, so a list from it could miss new blobs or show removed ones ([why](concepts.md#listing)).

```ts
import { pathToFileURL } from "node:url";
import { createFallbackAdapter, openBlobStore } from "@clockgrove/grovestore";

const main = await openBlobStore(pathToFileURL("main").href);
const copy = await openBlobStore(pathToFileURL("copy").href);
const older = await copy.put("only in the copy");

const adapter = createFallbackAdapter({ stores: [main, copy], write: "first" });
const store = await openBlobStore("fallback:", { adapters: [adapter] });

console.log(await main.has(older)); // false
console.log(new TextDecoder().decode(await store.get(older))); // only in the copy

const fresh = await store.put("new");
console.log(await main.has(fresh)); // true
console.log(await copy.has(fresh)); // true
```

## Read through a local cache

Keep recent blobs from an origin in a local folder, within a size limit. A read of a blob the cache lacks reads the origin and keeps the blob; the next read comes from the folder. Past `maxBytes` the least recently used blobs are removed. A cached blob never goes stale, because its hash names its bytes; a damaged one fails its check and is read from the origin again. Listing, writes and removals go to the origin, because the folder holds only some blobs.

```ts
import { pathToFileURL } from "node:url";
import { createCacheAdapter, openBlobStore } from "@clockgrove/grovestore";

const origin = await openBlobStore(pathToFileURL("origin").href);
const cache = await openBlobStore(pathToFileURL("cache").href);
const hash = await origin.put("hello");

const adapter = createCacheAdapter({ origin, cache, maxBytes: 10_000_000 });
const store = await openBlobStore("cache:", { adapters: [adapter] });

console.log(await cache.has(hash)); // false
console.log(new TextDecoder().decode(await store.get(hash))); // hello
console.log(await cache.has(hash)); // true
```

In production the origin is often an `https://` CDN or an `s3://` bucket; the code does not change.

## Keep large blobs in another store

Send small blobs to one store and large ones to another, such as a local folder and a bucket. `maxFirstBytes` sends a blob of at most that many bytes to the first store; `route` decides from the blob's hash and size instead (give one of the two). A read tries the first store, then the second. A listing merges both stores.

```ts
import { pathToFileURL } from "node:url";
import { createTieredAdapter, openBlobStore } from "@clockgrove/grovestore";

const small = await openBlobStore(pathToFileURL("small").href);
const large = await openBlobStore(pathToFileURL("large").href);

const bySize = createTieredAdapter({ first: small, second: large, maxFirstBytes: 16 });
const store = await openBlobStore("tiered:", { adapters: [bySize] });
const little = await store.put("tiny");
const big = await store.put("a blob of more than sixteen bytes");
console.log(await small.has(little), await large.has(little)); // true false
console.log(await small.has(big), await large.has(big)); // false true

const byRule = createTieredAdapter({
  first: small,
  second: large,
  route: ({ size }) => (size % 2 === 0 ? "first" : "second"),
  scheme: "even",
});
const evenStore = await openBlobStore("even:", { adapters: [byRule] });
console.log(await small.has(await evenStore.put("four"))); // true

let count = 0;
for await (const _hash of store.list()) count += 1;
console.log(count); // 3
```

## Accept an upload that names its hash

When a client sends the hash and size with an upload, stream the body straight into the store with `putStream`. The store hashes while it writes. If the bytes or their count differ, the call fails `hash_mismatch` and nothing appears under the key.

```ts
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("uploads").href);

// What a client sends: the hash and size it claims, and the body as a web stream.
const body = new TextEncoder().encode("frame 0001");
const claimed = createHash("sha256").update(body).digest("hex");

await store.putStream(claimed, new Blob([body]).stream(), { size: body.length });
console.log(await store.has(claimed)); // true

// A body that does not match its claimed hash is refused and leaves nothing behind.
const forged = new TextEncoder().encode("frame 0002");
const forgedHash = createHash("sha256")
  .update(new TextEncoder().encode("frame 0003"))
  .digest("hex");
try {
  await store.putStream(forgedHash, new Blob([forged]).stream(), { size: forged.length });
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // hash_mismatch
}
console.log(await store.has(forgedHash)); // false
```

In a Node HTTP server, `Readable.toWeb(request)` from `node:stream` turns the request body into the web stream `putStream` takes. When the client does not send a hash, write the body to a temporary file and use `putFile`, which hashes the file first.

## Pass a blob between tools

One tool stores a blob and hands another a [blob reference](concepts.md#blob-references): JSON text with the hash, size, content type and store. The receiver checks the store against the list it was configured to open before it opens anything, then checks the hash and the size.

```ts
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore, parseHash } from "@clockgrove/grovestore";

async function send(): Promise<void> {
  const store = await openBlobStore(pathToFileURL("outbox").href);
  const bytes = new TextEncoder().encode("hello");
  const hash = await store.put(bytes);
  const reference = {
    hash: `sha256:${hash}`,
    size: bytes.length,
    contentType: "text/plain",
    store: store.uri,
  };
  await writeFile("reference.json", JSON.stringify(reference));
}

async function receive(text: string, allowed: string[]): Promise<Uint8Array> {
  const ref = JSON.parse(text);
  if (
    typeof ref.hash !== "string" ||
    typeof ref.size !== "number" ||
    typeof ref.contentType !== "string" ||
    typeof ref.store !== "string"
  ) {
    throw new Error("not a blob reference");
  }
  if (!allowed.includes(new URL(ref.store).href))
    throw new Error(`store not on the list: ${ref.store}`);
  const store = await openBlobStore(ref.store);
  const bytes = await store.get(parseHash(ref.hash));
  if (bytes.length !== ref.size) throw new Error("size differs from the reference");
  return bytes;
}

await send();
const text = await readFile("reference.json", "utf8");
const allowed = [pathToFileURL("outbox").href];

console.log(new TextDecoder().decode(await receive(text, allowed))); // hello

const elsewhere = JSON.stringify({ ...JSON.parse(text), store: "s3://someone-elses-bucket/media" });
try {
  await receive(elsewhere, allowed);
} catch (error) {
  console.log((error as Error).message); // store not on the list: s3://someone-elses-bucket/media
}

try {
  await receive(JSON.stringify({ ...JSON.parse(text), hash: "sha256:nope" }), allowed);
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // invalid_input
}
```

The reference grants nothing: the receiver opens the store with its own credential sources, so a store it may not open stays closed whatever the reference says.

## Let a browser upload a blob

On an `s3` store, `uploadLink` gives a browser a link to `PUT` one blob straight to the bucket, so the bytes never pass through your server. The app is told the file's hash and size, makes the link, and sends it to the page. When the page reports it finished, the app reads the blob with a verified read and removes it on `hash_mismatch`, because a service might not enforce the SHA-256 (see [what each service enforces](concepts.md#upload-links)). The bucket's CORS rules must allow `PUT` from the page's origin with the headers `if-none-match` and `x-amz-checksum-sha256` (and `cache-control` on a store with `cacheControl=immutable`). This program plays the browser with `fetch`:

```ts
import { createHash } from "node:crypto";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";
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
if (!store.uploadLink) throw new Error("this store offers no upload links");

// The page tells the app the file's hash and size; here they come from the bytes the page will send.
const bytes = new TextEncoder().encode("a recording made in the browser");
const hash = createHash("sha256").update(bytes).digest("hex");
const link = await store.uploadLink(hash, { size: bytes.byteLength, expiresInS: 900 });

// In the page, `link` arrives as JSON and `file` is the chosen File. Send exactly `link.headers`;
// the browser sets Content-Length itself, and it must equal `size`:
//   const response = await fetch(link.url, { method: link.method, headers: link.headers, body: file });
const first = await fetch(link.url, { method: link.method, headers: link.headers, body: bytes });
console.log(first.status); // 200

const second = await fetch(link.url, { method: link.method, headers: link.headers, body: bytes });
console.log(second.status); // 412

async function confirm(hash: string): Promise<number> {
  try {
    return (await store.get(hash)).byteLength;
  } catch (error) {
    if (isStoreError(error) && error.kind === "hash_mismatch") await store.remove?.(hash);
    throw error;
  }
}
console.log(await confirm(hash)); // 31
```

The second upload fails because the key is held: a link never overwrites. A blob of another size, or other bytes where the service checks the SHA-256, is refused the same way. `get` holds the whole blob in memory; for a large blob, drain `await store.getStream(hash)` instead, which errors `hash_mismatch` at its end. Until `confirm` returns, keep your record of the upload pending. `stat(hash)` is a cheap check that the blob is present and its size is right, but it does not check the bytes.

To apply rules to this flow, wrap the store with `withRules` and serve it, or `openFiles` over it, with `serveStore` and an `uploadSecret`: `POST <name>?upload` checks the claimed size, type and name before signing the link, and `POST <name>?complete` checks the bytes and runs your `checks` before the file entry is written. See [Direct uploads under rules](reference.md#direct-uploads-under-rules).

On `az` and `gs` stores `store.uploadLink` is absent and `describe()` reports `upload` as `unsupported`: [why](adapters.md#azure-and-google-cloud-upload-links). Receive the bytes in your app and call `putStream`, or use an `s3` store.

## Serve files over HTTP

`serveStore(target, options)` turns a store, or the files of `openFiles`, into one function from a web `Request` to a `Response`. It answers download (`GET`, `HEAD`), list, upload (`PUT`) and remove (`DELETE`) under a base path, and every call is refused until your `authorize` function allows it. That function sees the operation, the name (the hash for a plain store), the request, and for an upload its declared size and type. It returns `true`, or a grant that limits names to a `prefix`, uploads to `maxSize` bytes and uploads to `contentTypes`, or a refusal. A change from another origin is refused unless `origins` lists it, and a download is an attachment unless you pass `disposition`, so a stored web page cannot run on your origin. An error answer holds only the error kind and, for some, a short reason, never a credential, a bucket name or a local path. Every option and status is in the [reference](reference.md#servestore).

All four programs below build the same handler over a `memory` store, let the caller `ada` write `text/*` files of at most 1000 bytes under `reports/`, and then call it as the host does.

### Next.js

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

### Hono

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

### Express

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

### Cloudflare Workers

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

### Send a large file straight to the bucket

A file that passes through your server is limited by its time and memory. On an `s3` store a browser can instead send the bytes to the bucket and tell the server when it is done. Set `uploadSecret` (at least 32 bytes) so the server can sign a completion token. The page then makes three calls:

1. `POST <path>?upload` with the JSON `{ "hash", "size", "contentType" }`. The `authorize` function is asked about a `put` with that size and type. The answer holds `link` (`url`, `method`, `headers`, `expiresAt`) and a `token`.
2. `PUT` the file to `link.url` with exactly `link.headers`, as in [Let a browser upload a blob](#let-a-browser-upload-a-blob).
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

## Limit what a store takes

`withRules` wraps a store with the rules an app sets once. Each refusal is a `RuleError` whose `rule` names what failed, and nothing is stored. This program limits size, type and name, and adds a check:

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRuleError, openBlobStore, openFiles, withRules } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const inner = await openBlobStore(pathToFileURL(dir).href);
const store = withRules(inner, {
  maxSize: 1024,
  types: ["image/*", "text/plain"],
  names: /^[a-z0-9-]+\.(png|txt)$/,
  checks: [(file) => file.size > 0],
});

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return "stored";
  } catch (error) {
    if (!isRuleError(error)) throw error;
    return error.rule;
  }
}

const note = new TextEncoder().encode("a short note");
console.log(await refusal(store.put(note, { contentType: "text/plain" }))); // stored
console.log(await refusal(store.put(new Uint8Array(2048), { contentType: "text/plain" }))); // size
console.log(await refusal(store.put(note, { contentType: "application/zip" }))); // type
console.log(await refusal(store.put(new Uint8Array(0), { contentType: "text/plain" }))); // check

const files = openFiles(store);
console.log(await refusal(files.put(note, { name: "notes.txt", contentType: "text/plain" }))); // stored
console.log(await refusal(files.put(note, { name: "Notes.TXT", contentType: "text/plain" }))); // name
```

The type check and the checks read the content after it is hashed and before any byte reaches the store, so a stream waits in `put`'s temporary file and memory stays flat. The type used is the claimed one when the bytes agree with it, and the detected one when they do not; add `matchType: true` to refuse a claim the bytes contradict. A store with `maxLinkLifeS` refuses a longer `share` or `uploadLink`, and `forceDownload: true` makes every share link `attachment`. [Rules](reference.md#rules) lists every option.

## Upload and show files from a browser

`createFileClient` from `@clockgrove/grovestore/browser` talks to the routes `serveStore` answers, from a page, with no dependency on a framework. It is small: it bundles no store and no adapter.

- **Hashing.** An upload first hashes the file in a Web Worker, a slice at a time, so memory stays flat for a file of any size. Without a worker it hashes on the calling thread, a slice at a time.
- **Skipping bytes.** It then asks the server whether it already holds those bytes (`POST <name>?stored`, which the server answers only with `reuseStored: true`). If it does, the server records the name and no bytes travel. Otherwise the client sends the file with `PUT`.
- **Progress.** `onProgress` receives `{ phase, loaded, total }` for the `hash`, `upload` and `download` phases.
- **Cancel.** A `signal` cancels hashing, the request and a download; the call rejects with the signal's reason.
- **Checked downloads.** A download is hashed as it arrives and compared with the answer's ETag hash. A mismatch fails `hash_mismatch`.
- **Errors.** An error answer becomes a `StoreError` of the server's kind, with `details.status` and, when the server gave one, `details.reason`.

The program runs the server and the client in one process. In a page you pass only `baseUrl: "/files"`; the `fetch` option here stands in for the network so the program runs in Node, where hashing falls back to the calling thread.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import { createFileClient, isStoreError } from "@clockgrove/grovestore/browser";

const handler = serveStore(openFiles(await openBlobStore("memory://browser-files")), {
  basePath: "/files",
  reuseStored: true,
  authorize: (call) => call.request.headers.get("x-user") === "ada",
});

const client = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
  headers: { "x-user": "ada" },
});

const file = new File(["hello from a page"], "hello.txt", { type: "text/plain" });

const first = await client.upload(file, {
  onProgress: (progress) => {
    if (progress.phase === "upload" && progress.loaded === progress.total) {
      console.log("sent", progress.loaded); // sent 17
    }
  },
});
console.log("skipped", first.skipped); // skipped false

const second = await client.upload(file, { name: "copy.txt" });
console.log("skipped", second.skipped); // skipped true

const downloaded = await client.download("copy.txt");
console.log(await downloaded.blob.text()); // hello from a page

const stranger = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
});
try {
  await stranger.list();
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind, error.details?.reason, error.details?.status); // forbidden not_allowed 403
}
```

The second upload sends no bytes: the store already holds them, and naming the hash is enough for the server to link them to `copy.txt`. The three frameworks below wrap the same client; each entry point also re-exports everything from the `browser` entry point.

### React

```sh
npm install react@^19.3.1
```

`useFileTransfer(client)` returns `{ state, upload, download, cancel, reset }`, and unmounting cancels a running transfer. `useFileListing(client, { prefix, limit })` returns the listing and a `refresh`. A component calls `upload(event.target.files[0])` from an input's `onChange` and reads `state.progress` to draw a bar. The program renders on the server, where the state is `idle`.

```ts
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createFileClient, useFileTransfer } from "@clockgrove/grovestore/react";

const client = createFileClient({ baseUrl: "http://localhost/files" });

function Uploader() {
  const { state } = useFileTransfer(client);
  return createElement("p", null, state.status);
}

console.log(renderToString(createElement(Uploader))); // <p>idle</p>
```

### Vue

```sh
npm install vue@^3.5.48
```

`useFileTransfer(client)` returns the same members with `state` as a read-only ref, and stopping the surrounding effect scope, such as an unmounted component, cancels the transfer. `useFileListing` returns `{ state, refresh }`.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import { createFileClient, useFileTransfer } from "@clockgrove/grovestore/vue";
import { effectScope } from "vue";

const handler = serveStore(openFiles(await openBlobStore("memory://vue-files")), {
  basePath: "/files",
  authorize: () => true,
});
const client = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
});

const scope = effectScope();
const transfer = scope.run(() => useFileTransfer(client))!;
console.log(transfer.state.value.status); // idle

await transfer.upload(new File(["vue"], "vue.txt", { type: "text/plain" }));
console.log(transfer.state.value.status); // done
scope.stop();
```

### Svelte

```sh
npm install svelte@^5.63.0
```

`fileTransfer(client)` is a Svelte store of the transfer with `upload`, `download`, `cancel` and `reset`; in a component write `$transfer.status`. `fileListing(client, options)` is a store of the list with `refresh`.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import { createFileClient, fileTransfer } from "@clockgrove/grovestore/svelte";
import { get } from "svelte/store";

const handler = serveStore(openFiles(await openBlobStore("memory://svelte-files")), {
  basePath: "/files",
  authorize: () => true,
});
const client = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
});

const transfer = fileTransfer(client);
console.log(get(transfer).status); // idle

await transfer.upload(new File(["svelte"], "svelte.txt", { type: "text/plain" }));
console.log(get(transfer).status); // done
```

## Store a stream whose hash is not known yet

When the hash and size are not known up front, `put(stream)` writes the bytes to a temporary file while it hashes them, then stores them under their hash. It resolves the hash; `store.blob(hash).stat()` gives the size. Memory stays flat. `maxSize` stops a stream that runs past a cap, and `tempDir` names the folder for the temporary file.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = await openBlobStore(pathToFileURL(dir).href);

const encoder = new TextEncoder();
const body = new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of ["frame ", "0001", " ready"]) controller.enqueue(encoder.encode(chunk));
    controller.close();
  },
});

const hash = await store.put(body, {
  maxSize: 1024,
  tempDir: tmpdir(),
});
console.log((await store.blob(hash).stat()).size); // 16
console.log(await store.has(hash)); // true
```

A stream longer than `maxSize` fails `invalid_input` with `details.maxSize` as soon as it passes the cap, and the stream is cancelled. On failure or abort nothing appears under a key and the temporary file is removed.

### Hosts with little local disk

The stream needs up to its size free in `tempDir` until the call settles. A file store needs the same again in its own folder.

- Set `maxSize` so a stream that is too large fails early instead of filling the disk.
- Point `tempDir` at a volume with room.
- A `tempDir` on tmpfs or another RAM-backed folder keeps the bytes in memory, so memory then grows with the stream.
- A full disk fails `unavailable` with `details.code` `"ENOSPC"`.
- When the hash and size are known up front, `putStream` needs no local disk at all.

## Read from a CDN

Any static host that serves the `<base>/sha256/<hash>` layout is a read-only store. That includes a public bucket URL in front of a store you write through `s3://`. `describe()` tells your app that writes are not possible here before it tries.

```ts
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const cdn = await openBlobStore("https://cdn.example.com/media");
const { identity, operations } = await cdn.describe();
console.log(identity); // anonymous
console.log(operations.get.state); // allowed
console.log(operations.put.state); // unsupported

try {
  await cdn.put("hello");
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // unsupported
}
```

`await cdn.get(hash)` then reads `https://cdn.example.com/media/sha256/<hash>` and verifies it. To serve these reads from a stub in tests, pass your own `fetch` in the options: `openBlobStore(uri, { fetch })`.

## Serve blobs through a CDN

Open an `s3`, `az` or `gs` store with `cacheControl=immutable` and every blob it writes carries `Cache-Control: public, max-age=31536000, immutable`, so a CDN in front of the bucket may cache each blob for ever: a blob never changes, because its URL names its hash.

The bucket keeps no type of yours: the store writes every blob as generic bytes (`application/octet-stream` or the service's default), and the type lives in your app's own record, because one blob can have more than one type. The same bytes uploaded as `notes.txt` (`text/plain`) and as `notes.md` (`text/markdown`), or a JSON file served as `application/json` or as `text/plain`, are one blob under one hash, so a type stored on the object would be whichever upload came last.

```ts
import { openBlobStore } from "@clockgrove/grovestore";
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
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com&cacheControl=immutable`,
  { credentialSources: [fromEnvironment] },
);

// The app's own records: the hash locates the bytes, the record holds the type and the name.
const records = new Map<string, { hash: string; type: string; name: string }>();
const bytes = new TextEncoder().encode("# Notes\n\nSame bytes, two types.\n");
records.set("1", { hash: await store.put(bytes), type: "text/plain", name: "notes.txt" });
records.set("2", { hash: await store.put(bytes), type: "text/markdown", name: "notes.md" });
console.log(records.get("1")?.hash === records.get("2")?.hash); // true

async function serve(id: string): Promise<Response> {
  const record = records.get(id);
  if (!record) return new Response("not found", { status: 404 });
  return new Response(await store.getStream(record.hash), {
    headers: {
      "content-type": record.type,
      // A record's hash and type never change, so the CDN may cache this route per record URL.
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="${record.name}"`,
    },
  });
}

const first = await serve("1");
console.log(first.status, first.headers.get("content-type")); // 200 text/plain
const second = await serve("2");
console.log(second.status, second.headers.get("content-type")); // 200 text/markdown
console.log((await second.text()).split("\n")[0]); // # Notes
```

Put the CDN in front of the app's `/files/<id>` route: it caches one response per record URL, with that record's type. Or point it straight at the bucket for the raw bytes at `<base>/sha256/<hash>`: they are served with the stored generic type and cached for ever by the header. For an upload you do not control, keep `attachment` and `nosniff`: see [Untrusted uploads](concepts.md#share-a-blob).

### Blobs stored before the option

Blobs written before you add the option stay as they are: the store never rewrites the headers of a blob it holds, and a `put` of such a blob, with `refresh` too, keeps the headers the object has (`s3` refresh copies them; `az` and `gs` refresh touch only metadata). A CDN therefore caches them by its own default rule. To give them the header, either have the CDN apply its own caching rule to the `<prefix>/sha256/` path, or set `Cache-Control` on those objects with the provider's own tools. On `gs`: `gcloud storage objects update gs://my-bucket/media/sha256/** --cache-control="public, max-age=31536000, immutable"`. On `s3`, a `CopyObject` of each object onto itself with `MetadataDirective: REPLACE` and `CacheControl`; on `az`, Set Blob Properties with `x-ms-blob-cache-control`. Both replace every header they set, so send the object's current `Content-Type` (and any other header it has) with the new `Cache-Control`, or it is lost.

## Show what a scoped key permits

A credential answer can list the operations its key permits. `describe()` then reports each one as `allowed` or `denied` with `learnedBy: "credential"`, before any call is made. Use it to hide actions a read-only key cannot perform. Set `expiresAt` on a temporary key and the `s3` adapter asks the source again once it lapses.

```ts
import { openBlobStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const readOnlyKey: CredentialSource = {
  name: "read-only key",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return {
      kind: "key",
      id,
      secret,
      operations: ["get", "has", "list"],
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    };
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [readOnlyKey] },
);
const { operations } = await store.describe();
console.log(operations.get.state, operations.get.learnedBy); // allowed credential
console.log(operations.put.state, operations.put.learnedBy); // denied credential
```

The list describes the key; it does not enforce anything. The bucket's own permissions decide what a call can do, and a call's outcome updates `describe()`.

## Find what changed since the last pass

Report the blobs added, removed and rewritten since the previous listing, with no blob read. The previous pass is a snapshot file with one line per blob: its hash and write identity. `listEntries()` and the snapshot are both in ascending hash order, so one merge walk compares them and writes the new snapshot as it goes. A checkpoint file holds the last hash, the counts and the snapshot's length so far. An interrupted pass calls `listEntries({ after })` and carries on from there instead of starting over. A rewritten blob has the same hash and a different write identity.

```ts
import { createReadStream } from "node:fs";
import { access, mkdtemp, open, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";
import type { BlobStore } from "@clockgrove/grovestore";

interface Progress {
  after?: string;
  bytes: number;
  added: number;
  removed: number;
  rewritten: number;
}

async function pass(store: BlobStore, dir: string): Promise<string> {
  if (!store.listEntries) throw new Error(`${store.uri} cannot list entries`);
  const [previous, next, checkpoint] = ["previous", "next", "checkpoint"].map((n) => join(dir, n));
  const progress: Progress = await readFile(checkpoint, "utf8").then(JSON.parse, () => ({
    bytes: 0,
    added: 0,
    removed: 0,
    rewritten: 0,
  }));
  const { after } = progress;
  await truncate(next, progress.bytes).catch(() => writeFile(next, ""));

  const lines = await access(previous).then(
    () => createInterface({ input: createReadStream(previous) })[Symbol.asyncIterator](),
    () => (async function* (): AsyncGenerator<string> {})(),
  );
  let old = await lines.next();
  const advance = async () => {
    do old = await lines.next();
    while (!old.done && after !== undefined && old.value.slice(0, 64) <= after);
  };
  while (!old.done && after !== undefined && old.value.slice(0, 64) <= after)
    old = await lines.next();

  const out = await open(next, "a");
  let count = 0;
  for await (const { hash, identity } of store.listEntries(after ? { after } : {})) {
    const line = `${hash} ${JSON.stringify(identity)}`;
    while (!old.done && old.value.slice(0, 64) < hash) {
      progress.removed++;
      await advance();
    }
    if (!old.done && old.value.slice(0, 64) === hash) {
      if (old.value !== line) progress.rewritten++;
      await advance();
    } else {
      progress.added++;
    }
    await out.appendFile(`${line}\n`);
    progress.bytes += Buffer.byteLength(line) + 1;
    progress.after = hash;
    if (++count % 1000 === 0) await writeFile(checkpoint, JSON.stringify(progress));
  }
  while (!old.done) {
    progress.removed++;
    await advance();
  }
  await out.close();
  // Drop the checkpoint first: a crash before the rename then restarts the pass instead of resuming a stale one.
  await rm(checkpoint, { force: true });
  await rename(next, previous);
  return `added ${progress.added} removed ${progress.removed} rewritten ${progress.rewritten}`;
}

const dir = await mkdtemp(join(tmpdir(), "changes-"));
const store = await openBlobStore(pathToFileURL(join(dir, "blobs")).href);
const [one] = await Promise.all(["one", "two", "three"].map((text) => store.put(text)));
console.log(await pass(store, dir)); // added 3 removed 0 rewritten 0

await store.put("four");
await store.remove?.(one);
console.log(await pass(store, dir)); // added 1 removed 1 rewritten 0
console.log(await pass(store, dir)); // added 0 removed 0 rewritten 0
```

A new hash can sort anywhere, so `after` resumes an interrupted pass; it does not find new blobs on its own. Each pass reads the whole listing and no blob. S3 and GCS return up to 1,000 names per request and Azure up to 5,000, so a pass over 1,000,000 blobs is about 1,000 list requests on S3 or GCS and 200 on Azure. A `file` pass is one directory read plus one stat per blob for `listEntries`: 6.2 s for 200,000 blobs. On the cloud stores memory stays at one entry at a time, because the snapshot is streamed; a `file` store holds the names after `after` while it sorts them, about 230 bytes each ([measured](adapters.md#file-a-local-folder)). Check `(await store.describe()).operations.list.resumes` before relying on `after`.

## Collect what several subagents saved under one name

Each subagent saves its result as `reports/summary.md`. No save replaces another, so the reader lists them all with `byName` and reads each by id. It does not ask for the latest: with writers running at once, "latest" would drop all but one result. Each writer keeps the `id` that `put` returned.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);

const subagents = ["north", "south", "east"];
await Promise.all(
  subagents.map((area) =>
    files.put(`summary of ${area}`, {
      name: "reports/summary.md",
      contentType: "text/markdown",
      metadata: { area },
    }),
  ),
);

const saved = await Array.fromAsync(files.byName("reports/summary.md"));
const texts: string[] = [];
for (const { id } of saved) {
  const entry = await files.get(id);
  texts.push(await store.blob(entry.hash).text());
}
console.log(saved.length); // 3
console.log(texts.sort().join(", ")); // summary of east, summary of north, summary of south
```

## Download a set of files as one ZIP

`files.zip` streams named files, or blobs by hash, as one ZIP with one blob open at a time, so a large set costs no more memory than a small one. Hand the stream to a `Response`; a compressed file named by its name is unpacked into the archive, while a hash goes in as the stored bytes.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("first", { name: "report/a.txt" });
await files.put("second", { name: "report/b.txt", compress: true });

const response = new Response(
  files.zip(["report/a.txt", { name: "report/b.txt", path: "b.txt" }]),
  {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="report.zip"',
    },
  },
);
console.log(response.headers.get("Content-Type")); // application/zip
console.log((await response.blob()).size > 0); // true
```

A name with no entry errors the stream with `not_found` after the headers are sent, so check the names first when the client must see a status code.

## Read an uploaded ZIP in as files

`files.unzip` stores each file of a ZIP under its path, after checking the whole directory. Pass a `Blob`: on Node, `openAsBlob(path)` from `node:fs` reads from disk as needed, so memory stays flat for a large upload. `maxEntries` (default 10000, counting folder entries as well as files) and `maxBytes` (default 1 GiB of unpacked bytes) bound what an archive may hold, and a path that climbs refuses the whole archive. Files stored before a failure found while unpacking stay, so give each upload its own `prefix`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("hello", { name: "greeting.txt" });
const archive = await new Response(files.zip(["greeting.txt"])).blob();
// With an upload on disk: const archive = await openAsBlob(path) from "node:fs".

const entries = await files.unzip(archive, {
  prefix: "uploads/42/",
  maxBytes: 10_000_000,
  compress: true,
});
console.log(entries.map((entry) => entry.name).join()); // uploads/42/greeting.txt
console.log(await new Response(await files.read(entries[0])).text()); // hello
```

## Read part of a blob

`getRangeUnverified` streams just a byte range, such as the head of a large file. The bytes are **not checked against the hash**: only a whole read (`get`, `getStream` or `getFile`) is verified. A range past the end stops at the end, and an offset at or past the end gives an empty stream. Every built-in adapter offers it; check `store.getRangeUnverified` before you call.

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const hash = await store.put("hello world");

if (store.getRangeUnverified) {
  const stream = await store.getRangeUnverified(hash, { offset: 6, length: 5 });
  console.log(await new Response(stream).text()); // world
}
```

`withStoreFaults` treats a range read as `get`, so `inject` reaches it the same way.

## Show transfer progress

`onProgress` takes `{ bytes, total?, skipped? }`. `putFile` and `putStream` know `total` on every call; `getFile` gives it on the last call. Every successful transfer ends with a call where `bytes` equals `total`.

```ts
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore, type TransferProgress } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = await openBlobStore(pathToFileURL(join(dir, "store")).href);
const source = join(dir, "source.bin");
await writeFile(source, new Uint8Array(1024 * 1024));

let last: TransferProgress | undefined;
const hash = await store.putFile(source, {
  onProgress(progress) {
    last = progress;
    if (progress.total) console.error(`${Math.floor((progress.bytes / progress.total) * 100)}%`);
  },
});
console.log(last?.bytes === last?.total); // true

await store.getFile(hash, join(dir, "copy.bin"), {
  onProgress(progress) {
    last = progress;
  },
});
console.log(last?.bytes === 1024 * 1024); // true
```

Calls come at most one per 100 ms, plus the first and the last. A callback that throws is dropped for the rest of that call and the transfer goes on.

## Carry a large upload on after a crash

A `putFile` to a store that resumes uploads (`describe().operations.put.resumes` is `true`: `s3`, `az`, `gs` and `memory`) sends the file in parts and keeps them if the call is aborted or fails. `onResumeToken` gives a token before the first part goes. Keep it anywhere (a file, a database row); it holds no credential. After a crash or a pause, `putFile(path, { resume: token })` checks the parts the store holds against the file and sends only the missing ones.

```ts
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlobStore } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const source = join(dir, "source.bin");
await writeFile(source, new Uint8Array(3000).fill(7));
const store = await openBlobStore("memory://");
console.log((await store.describe()).operations.put.resumes); // true

let token = "";
const pause = new AbortController();
try {
  await store.putFile(source, {
    partSize: 1000,
    signal: pause.signal,
    onResumeToken: (value) => {
      token = value;
      pause.abort();
    },
  });
} catch {
  console.log("paused"); // paused
}

const hash = await store.putFile(source, { resume: token, partSize: 1000 });
console.log((await store.stat(hash)).size); // 3000
```

Pausing is aborting the call's `signal`. A resumable call keeps its parts on abort and on failure, so the token stays good. `partSize` (default 8 MiB) sets the bytes of each part of a new upload; the store raises it to the store's smallest part and to fit its most parts, and a resume uses the size in the token.

On resume:

- A file that changed since the upload began fails `hash_mismatch` with `details.reason` `"changed"`, and nothing is stored under the hash.
- A blob that is already stored resolves its hash, whatever the parts.
- An upload the store no longer has fails `not_found` on `s3`: start again with no `resume`. `gs` and `az` cannot tell a dropped or abandoned upload from one with no part stored yet, so there the resume sends every part again and resolves the hash.
- A token that is not one, or is for another store, fails `invalid_input` with `details.reason` `"token"`.

To give up, `await store.abandonUpload(token)` removes the stored parts and resolves `true`, or `false` where the store cannot remove them (`az` drops them on its own after a week). A store with no resumable uploads (`file`, `https`) has no `abandonUpload`, and `putFile` with `resume` or `onResumeToken` fails `unsupported`. Per-store limits: [Adapters](adapters.md).

## Put a deadline on a call

Pass `AbortSignal.timeout(ms)` to bound a whole call. A call that runs out of time rejects with the signal's `TimeoutError`, which is not a `StoreError`; a store failure still is. Aborting a write leaves nothing under the key.

```ts
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const folder = await mkdtemp(join(tmpdir(), "blobs-"));
const path = join(folder, "report.bin");
await writeFile(path, "report");
const store = await openBlobStore(pathToFileURL(join(folder, "store")).href);

const signal = AbortSignal.timeout(10_000);
try {
  const hash = await store.putFile(path, { signal });
  console.log(await store.has(hash)); // true
} catch (error) {
  if (isStoreError(error)) console.log(`store failed: ${error.kind}`);
  else if (signal.aborted) console.log("out of time");
  else throw error;
}
```

## Trace each call with OpenTelemetry

Pass an `observer` to `openBlobStore` and it is told when each call starts and ends. This one opens a span on `start` and closes it on `end`; `id` pairs the two. OpenTelemetry is your app's dependency, not the package's. A simple span processor exports in the background, so the program flushes the provider before it reads the spans.

```ts
import { SpanStatusCode, trace } from "@opentelemetry/api";
import type { Span } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const tracer = provider.getTracer("grovestore-recipe");

const open = new Map<number, Span>();
const store = await openBlobStore("memory://traced", {
  observer(event) {
    if (event.phase === "start") {
      open.set(
        event.id,
        tracer.startSpan(`grovestore ${event.operation}`, {
          attributes: {
            "store.scheme": event.scheme,
            ...(event.hash && { "store.hash": event.hash }),
          },
        }),
      );
      return;
    }
    const span = open.get(event.id);
    open.delete(event.id);
    if (!span) return;
    span.setAttribute("store.bytes", event.bytes);
    span.setAttribute("store.outcome", event.outcome);
    if (event.errorKind) span.setAttribute("store.error_kind", event.errorKind);
    if (event.outcome === "failed") span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  },
});

const hash = await store.put("hello");
await store.get(hash);
for await (const chunk of await store.getStream(hash)) void chunk;
try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
}

await provider.forceFlush();
const rows = exporter.getFinishedSpans().map((span) => {
  const {
    "store.bytes": bytes,
    "store.outcome": outcome,
    "store.error_kind": kind,
  } = span.attributes;
  return `${span.name} ${bytes} ${outcome} ${kind ?? "-"}`;
});
console.log(rows[0]); // grovestore put 5 ok -
console.log(rows[1]); // grovestore get 5 ok -
console.log(rows[2]); // grovestore getStream 5 ok -
console.log(rows[3]); // grovestore get 0 failed not_found
```

## Keep an append-only audit log

The observer is called synchronously and its result is not awaited, so this one chains each write onto a queue and waits for the queue before reading the log. Events never hold credentials, URLs or bytes, so the log is safe to keep.

```ts
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const folder = await mkdtemp(join(tmpdir(), "audit-"));
const logPath = join(folder, "audit.log");
let queue: Promise<void> = Promise.resolve();

try {
  const store = await openBlobStore("memory://audited", {
    observer(event) {
      if (event.phase !== "end") return;
      const { phase, id, durationMs, ...rest } = event;
      const line = `${JSON.stringify({ time: new Date().toISOString(), ...rest })}\n`;
      queue = queue.then(() => appendFile(logPath, line, { flag: "a" }));
    },
  });

  const hash = await store.put("hello");
  await store.get(hash);
  try {
    await store.get("0".repeat(64));
  } catch (error) {
    if (!isStoreError(error)) throw error;
  }

  await queue;
  const rows = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => {
      const { operation, scheme, bytes, outcome, errorKind } = JSON.parse(line);
      return `${operation} ${scheme} ${bytes} ${outcome} ${errorKind ?? "-"}`;
    });
  console.log(rows[0]); // put memory 5 ok -
  console.log(rows[1]); // get memory 5 ok -
  console.log(rows[2]); // get memory 0 failed not_found
} finally {
  await rm(folder, { recursive: true, force: true });
}
```

## React when files change

A bucket tells you when a blob or a named file is written or removed, and `readStoreEvents` turns that notification into the same `StoreEvent` for every provider: `id`, `action` (`stored` or `removed`), `source`, `time`, and the `hash` or `name` that changed. Objects that are not the store's blobs or named files, and objects under another prefix or in another bucket, are left out. This program reads the example message from AWS's "Event message structure", with its key set to a blob's key.

```ts
import { createHash } from "node:crypto";
import { readStoreEvents } from "@clockgrove/grovestore";

const hash = createHash("sha256").update("hello").digest("hex");
const message = {
  Records: [
    {
      eventVersion: "2.2",
      eventSource: "aws:s3",
      awsRegion: "us-west-2",
      eventTime: "1970-01-01T00:00:00.000Z",
      eventName: "ObjectCreated:Put",
      userIdentity: { principalId: "AIDAJDPLRKLG7UEXAMPLE" },
      requestParameters: { sourceIPAddress: "127.0.0.1" },
      responseElements: {
        "x-amz-request-id": "C3D13FE58DE4C810",
        "x-amz-id-2": "FMyUVURIY8/IgAtTv8xRjskZQpcIZ9KG4V5Wp6S7S/JRWeUWerMUE5JgHvANOjpD",
      },
      s3: {
        s3SchemaVersion: "1.0",
        configurationId: "testConfigRule",
        bucket: {
          name: "amzn-s3-demo-bucket",
          ownerIdentity: { principalId: "A3NL1KOZZKExample" },
          arn: "arn:aws:s3:::amzn-s3-demo-bucket",
        },
        object: {
          key: `media/sha256/${hash}`,
          size: 5,
          eTag: "5d41402abc4b2a76b9719d911017c592",
          sequencer: "0A1B2C3D4E5F678901",
        },
      },
    },
  ],
};

for (const event of readStoreEvents(message, { store: "s3://amzn-s3-demo-bucket/media" })) {
  console.log(`${event.action} ${event.source} ${event.hash} ${event.size} bytes`); // stored s3 <...> 5 bytes
  console.log(event.id.startsWith("s3:amzn-s3-demo-bucket/media/sha256/")); // true
}
```

An endpoint that a provider calls takes a `Request` through `receiveStoreEvents`, which checks it first and answers a handshake with `reply`. This handler serves an Event Grid subscription on an Azure container. Event Grid asks for the validation code before it delivers anything:

```ts
import { receiveStoreEvents } from "@clockgrove/grovestore";

const code = "512d38b6-c7b8-40c8-89fe-f46f9e9622b6";
const request = new Request("https://app.example.com/store-events", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify([
    {
      id: "2d1781af-3a4c-4d7c-bd0c-e34b19da4e66",
      topic:
        "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/myaccount",
      subject: "",
      data: {
        validationCode: code,
        validationUrl: "https://rp-example.eventgrid.azure.net/validate",
      },
      eventType: "Microsoft.EventGrid.SubscriptionValidationEvent",
      eventTime: "2026-01-01T00:00:00.000Z",
      metadataVersion: "1",
      dataVersion: "2",
    },
  ]),
});

const result = await receiveStoreEvents(request, { store: "az://myaccount/media" });
console.log(result.events.length); // 0
console.log(result.reply?.validationResponse === code); // true
```

In a real handler, return `Response.json(result.reply)` when `reply` is set, `new Response(null, { headers: result.replyHeaders })` when `replyHeaders` is set, and otherwise answer `200` once you have recorded each event. For `subscribeUrl`, send a `GET` to it and answer `200`. A `StoreError` of kind `unauthenticated` means the check failed: answer `401`. `unavailable` means a signing key could not be fetched: answer `503` and the provider retries.

Delivery is at least once and not in order. Record each event's `id` and skip one you have seen, and compare `time` before you act on a change to a blob you already hold. Watching a local folder is not covered: a `file` store has no notifications.

### Setup for each provider

Point each notification at the store's prefix, so only its objects are announced, and name `store` as the same bucket and prefix.

- **S3 to SQS.** Add a bucket notification configuration with a queue destination for `s3:ObjectCreated:*` and `s3:ObjectRemoved:*` and a prefix filter `<prefix>/`, using `aws s3api put-bucket-notification-configuration`. The queue's policy must allow `s3.amazonaws.com` to `sqs:SendMessage` from the bucket. Read with `ReceiveMessage` and pass each of its `Messages` to `readStoreEvents`; delete a message once handled.
- **S3 to SNS.** Give the topic a policy that lets the bucket publish, point the same notification configuration at the topic, and subscribe your HTTPS endpoint with `aws sns subscribe --protocol https`. Leave raw message delivery off. `receiveStoreEvents` verifies each message; for the subscription's confirmation it returns `subscribeUrl`, and a `GET` to it confirms. Pass `sns: { topicArns: [...] }` with your topic's ARN: without it, or from another topic, a message fails `unauthenticated`, since any AWS account can subscribe your endpoint to its own topic.
- **S3 to EventBridge.** Turn on EventBridge notifications for the bucket, then add a rule with source `aws.s3` and detail types `Object Created` and `Object Deleted`, and an SQS queue, a Lambda function or an API destination as its target. A queue or function receives the event for `readStoreEvents`; an API destination calls your endpoint, which `receiveStoreEvents` reads without a check, so keep a secret in the URL or use the connection's API key header.
- **S3 to Lambda.** Make the function a notification destination of the bucket and pass its `event` to `readStoreEvents`.
- **R2 to Queues.** Run `npx wrangler r2 bucket notification create <bucket> --event-type object-create --event-type object-delete --queue <queue> --prefix <prefix>/`. The queue's consumer Worker passes `batch.messages.map((m) => m.body)` to `readStoreEvents`. Importing from `@clockgrove/grovestore` in a Worker resolves to the core, which has both functions.
- **Google Cloud to Pub/Sub.** Run `gcloud storage buckets notifications create gs://<bucket> --topic=<topic> --payload-format=json --object-prefix=<prefix>/ --event-types=OBJECT_FINALIZE,OBJECT_DELETE`. With a pull subscription, pass each received message to `readStoreEvents`. With a push subscription, create it with authentication (a service account and an audience) and call `receiveStoreEvents(request, { store, pubsub: { audience, email } })` with that audience and the service account's email (both are required, since any Google service account can mint a token for your audience); a push with no valid token fails `unauthenticated`.
- **Azure to Event Grid.** Run `az eventgrid event-subscription create` on the storage account with `--included-event-types Microsoft.Storage.BlobCreated Microsoft.Storage.BlobDeleted` and `--subject-begins-with /blobServices/default/containers/<container>/blobs/<prefix>/`. A webhook endpoint calls `receiveStoreEvents` and answers the validation handshake with `reply`; a CloudEvents schema subscription also sends an `OPTIONS` check answered with `replyHeaders`. Or use a Storage Queue destination, and pass each message it holds, parsed from JSON, to `readStoreEvents`. Event Grid does not sign deliveries: protect the endpoint with a secret in its URL that you check, or with Microsoft Entra delivery authentication.

## Test your error handling

`withStoreFaults` wraps any adapter so chosen calls fail with a chosen error kind. Use it to prove that your app does the right thing on each failure without breaking a real store. For `hash_mismatch` on `get`, it returns altered bytes, so the store's own check raises the error.

```ts
import { pathToFileURL } from "node:url";
import { fileAdapter, isStoreError, openBlobStore, withStoreFaults } from "@clockgrove/grovestore";

// Every read fails as if the disk were unreachable.
const flaky = withStoreFaults(fileAdapter, (call) =>
  call.operation === "get" ? "unavailable" : undefined,
);
const store = await openBlobStore(pathToFileURL("media").href, { adapters: [flaky] });

const hash = await store.put("hello");
try {
  await store.get(hash);
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind, error.details.injected); // unavailable true
}

// Corrupted bytes on read are caught by the store's hash check.
const corrupt = withStoreFaults(fileAdapter, (call) =>
  call.operation === "get" ? "hash_mismatch" : undefined,
);
const checked = await openBlobStore(pathToFileURL("media").href, { adapters: [corrupt] });
try {
  await checked.get(hash);
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // hash_mismatch
}
```

`inject` receives `{ operation, hash? }`, where `operation` is `open`, `describe`, `put`, `get`, `has`, `list`, `remove`, `share` or `upload`, and returns an error kind or `undefined`. `put` covers `putStream` and `putFile`; `get` covers `getStream` and `getFile`.

## Give an agent a store

`aiSdkTools` gives the Vercel AI SDK tools over a store: read, range, check and list by default. Install the SDK first (see [Agent tools](reference.md#agent-tools)). This program scripts the model so it runs with no provider: it calls `read_blob` with a hash, then answers. A real app passes its provider's model in place of `MockLanguageModelV4`.

```ts
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { openBlobStore } from "@clockgrove/grovestore";
import { aiSdkTools } from "@clockgrove/grovestore/ai-sdk";

const store = await openBlobStore("memory:");
const hash = await store.put("hello grove");

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const steps = [
  {
    content: [
      {
        type: "tool-call" as const,
        toolCallId: "a",
        toolName: "read_blob",
        input: JSON.stringify({ hash }),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    usage,
    warnings: [],
  },
  {
    content: [{ type: "text" as const, text: "The blob says hello grove." }],
    finishReason: { unified: "stop" as const, raw: undefined },
    usage,
    warnings: [],
  },
];
let next = 0;
const model = new MockLanguageModelV4({ doGenerate: async () => steps[next++] ?? steps[1]! });

const agent = aiSdkTools(store);
console.log(Object.keys(agent.tools).join(" ")); // read_blob read_range check_blob list_blobs

const result = await generateText({
  model,
  prompt: "What is in the blob?",
  ...agent,
  stopWhen: stepCountIs(3),
});
console.log(result.text); // The blob says hello grove.
```

The tools return a blob's text, or for binary a description with its type, size and hash. Content the model reads is untrusted: keep `put`, `share` and `remove` off, or set them to `"approval"`, wherever a blob's text could steer the agent.

## Check your own S3 endpoint

`runStoreSuite` runs the conformance checks against any `s3` store, so it shows whether an S3-compatible service works with the adapter. The program reads the endpoint, bucket and key from the environment, writes under a fresh prefix and prints whether the suite passed, then each failed check. A passing run prints `true` alone; some checks are always skipped, such as `put unsupported` and, with no `place`, `wrong bytes`.

```ts
import { randomUUID } from "node:crypto";
import { runStoreSuite, s3Adapter } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.AWS_ACCESS_KEY_ID;
    const secret = process.env.AWS_SECRET_ACCESS_KEY;
    return id && secret ? { kind: "key", id, secret } : undefined;
  },
};

const options = new URLSearchParams({
  endpoint: process.env.S3_ENDPOINT ?? "",
  region: process.env.S3_REGION ?? "us-east-1",
  forcePathStyle: "true",
});
if (process.env.S3_CONDITIONAL_WRITES) {
  options.set("conditionalWrites", process.env.S3_CONDITIONAL_WRITES);
}
const uri = `s3://${process.env.S3_BUCKET}/check-${randomUUID()}?${options}`;

const report = await runStoreSuite({
  adapter: s3Adapter,
  uri,
  credentialSources: [fromEnvironment],
});
console.log(report.passed); // true
for (const check of report.checks) {
  if (check.status === "failed") console.log(check.name, check.error);
}
```

Set `S3_ENDPOINT`, `S3_BUCKET`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. `S3_REGION` defaults to `us-east-1`. Set `S3_CONDITIONAL_WRITES=false` for a service that rejects `If-None-Match`.

The suite writes about 1,000 small blobs and one of 12 MiB under the prefix, then removes them. Use a scratch bucket. If `round trip` or `put stream` fails with a 501 or 400 status, run it again with `S3_CONDITIONAL_WRITES=false`; [Without conditional writes](adapters.md#without-conditional-writes) says what that changes. The [compatibility table](adapters.md#s3-compatible-services) lists what is known for each service.
