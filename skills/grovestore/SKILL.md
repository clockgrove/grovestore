---
name: grovestore
description: Store, name, read, stream, share, sync and delete files with @clockgrove/grovestore, one Node.js API (also Cloudflare Workers) over local folders, HTTPS hosts, AWS S3, Cloudflare R2, Azure Blob, Google Cloud Storage and Vercel Blob, keyed by SHA-256 hash. Use this whenever code imports @clockgrove/grovestore, calls openBlobStore or openFiles, or runs the grovestore command, and when a Node or TypeScript app needs content-addressed or deduplicated file storage, files kept by name with metadata or expiry, uploads that go to a folder in development and a bucket in production, an upload and download route or browser uploads with progress, upload limits, verified downloads, agent tools for the AI SDK, OpenAI Agents SDK, Claude Agent SDK or MCP, presigned S3, R2 or Google Cloud Storage links, Azure SAS links, or help with a StoreError such as unauthenticated, unsupported or hash_mismatch.
license: MIT
---

# GroveStore

`openBlobStore(uri)` returns a store. The URI picks the backend; the methods are the same on each. A blob's key is the SHA-256 of its bytes, and every read is checked against it.

GroveStore needs Node 24 or later and ESM. The installed type declarations (`dist/index.d.ts` in the package; and `dist/blob-store-core.d.ts`, where the store's types are declared) are the authority on signatures for the version in use.

```sh
npm install @clockgrove/grovestore
```

```ts
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(process.env.STORE_URI ?? pathToFileURL("media").href);

await writeFile("photo.txt", "a stand-in for a large photo");
const hash = await store.putFile("photo.txt");
await store.getFile(hash, "copy.txt");

const noteHash = await store.put("hello"); // a string, bytes, a Blob or a stream
console.log(await store.blob(noteHash).text()); // hello
const settingsHash = await store.put(JSON.stringify({ theme: "dark" }));
console.log(await store.blob(settingsHash).json()); // { theme: 'dark' }
const reader = store.readonly(); // give code that only reads this view: it has no put or remove
console.log(await reader.has(noteHash)); // true

try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // not_found
}
```

Take the URI from configuration, as here, so the same code runs on a folder and a bucket. Build `file` URIs with `pathToFileURL(path).href`: joining strings breaks on Windows drives, spaces and relative paths.

## Design around the hash

- **Decide where the record lives.** `put` on a store keeps bytes only and returns their hash. When the app has a database, save the hash there with the file's name, type and owner. When it has none, `openFiles(store)` keeps a name, content type, metadata and expiry in the store itself. See [Files with names](#files-with-names-openfiles-or-plain-hashes).
- **An edit is a new hash.** Store the new bytes, then update the record. There is no overwrite.
- **Equal files share one blob.** Two records can point at the same hash, so deleting one record must not delete the blob while another needs it. See [Delete safely](#delete-safely).

`parseHash(text)` turns uppercase hex, `sha256:<hex>` or `sha256-<base64>` (the integrity form other tools print) into the store's lowercase hex hash. Malformed input fails `invalid_input`. Store methods take only the lowercase form, so convert before the call.

## Pick a method

| You have                               | Use                                              | Memory         |
| -------------------------------------- | ------------------------------------------------ | -------------- |
| a file on disk                         | `putFile(path)`, or `put(file)` for a `Blob`     | flat           |
| a string or small bytes in memory      | `put(text)`, `put(bytes)`                        | the whole blob |
| a stream, with its hash and size known | `putStream(hash, stream, { size })`              | flat           |
| a stream whose hash you do not know    | `put(stream, { maxSize?, tempDir? })`            | flat; needs disk in `tempDir` |
| a hash, and want a file                | `blob(hash).file(path)`, `getFile(hash, path)`   | flat           |
| a hash, and want to pipe it            | `blob(hash).stream()`, `getStream(hash)`         | flat           |
| a hash, and want only part of it       | `getRangeUnverified?(hash, { offset, length? })` | flat           |
| a hash, and want text or JSON          | `blob(hash).text()`, `blob(hash).json()`         | the whole blob |
| a hash, and want small bytes           | `blob(hash).bytes()`, `get(hash)`                | the whole blob |
| a hash, and want its size              | `stat(hash)`: `{ size, modifiedAt? }`            | none           |
| many files to store                    | `putFiles(store, paths)`                         | flat           |
| many hashes to write to files          | `getFiles(store, [{ hash, path }])`              | flat           |
| many hashes to check                   | `hasMany(store, hashes)`                         | flat           |
| many hashes to remove                  | `removeMany(store, hashes, { condition? })`      | flat           |
| a second store to bring up to date     | `syncStores(source, target, { mirror?, dryRun? })` | grows with the number of entries and blobs |

The four bulk calls take any iterable or async iterable (`hasMany` and `removeMany` take `store.list()` and `store.listEntries()` as they are; `putFiles` takes file paths and `getFiles` takes `{ hash, path }`) and yield `{ input, ok: true, value }` or `{ input, ok: false, error }` in completion order, so check `ok` and match by `input`. They run `concurrency` calls at once (default 8) and pull inputs only as slots free, so memory stays flat (`syncStores` is not one of them: it holds every source entry and hash while it plans). `stopOnError: true` stops at the first failure and rejects with it; `signal` aborts the running calls and rejects with `signal.reason`. `runMany(inputs, work)` runs your own per-input work the same way.

`syncStores(source, target)` copies the blobs and named-file entries the target lacks (a file is skipped when `target.has(hash)`); it stores every file before any entry, so an interrupted call leaves no entry without its file and a second call finishes. `mirror: true` (default false) also removes target entries and blobs the source lacks, and fails `invalid_input` on an empty source unless `allowEmptySource: true`. `dryRun: true` returns the `{ plan }` and changes nothing.

`az`, `gs`, `s3`, `vercel-blob`, `file` and `memory` stores take writes. An `https` store is read only.

`store.blob(hash)` makes no request until you call a read on it: `bytes()`, `text()`, `json<T>()`, `blob()`, `stream()`, `file(path)`, `stat()`, `exists()`, and `share` and `remove` where the store has them. Every read is checked against the hash. `text()` and `json()` fail `invalid_input` with `details.reason` `"not_utf8"` or `"not_json"` when the bytes are not UTF-8 or JSON. `put` takes a string, `Uint8Array`, `ArrayBuffer`, `Blob`, `File` or web stream and returns only the hash; `maxSize` caps any of them.

`store.readonly()` is a frozen view with `get`, `has`, `stat`, `getStream`, `getFile`, `blob`, `list` and the like, and no `put`, `putStream`, `putFile`, `remove`, `removeIf`, `share` or `uploadLink`, in the types and at run time. Pass it to code that serves reads. Its `describe()` says `readonly: true`.

A `file` store removes temporary files (`.<hash>.<uuid>.tmp` in `sha256`) more than 1 hour old on a write, which clears a killed writer's leftovers; a running write keeps its file fresh.

Streams are web `ReadableStream`s. `pipeline` from `node:stream/promises` takes one directly as a source. For a Node stream going into `putStream`, use `Readable.toWeb` from `node:stream`. `Readable.fromWeb` may need a cast to the `ReadableStream` type of `node:stream/web` when the DOM types are loaded.

`getRangeUnverified` is not checked against the hash (the name says so); only a whole read is verified. Check that the method exists before calling it. `getStream` can only tell that bytes are wrong at the end, so it errors there instead of closing. Anything written from it is good only after a clean end. Move bytes with `pipeline` from `node:stream/promises`, which passes the error on and destroys the destination, rather than reading chunks and ignoring the failure.

## Accept uploads and serve them over HTTP

A request body has no known hash, so it goes through a temporary file (`put(Readable.toWeb(req), { maxSize })` does this for you):

```ts
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);

async function save(req: IncomingMessage) {
  const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
  const hash = await store.put(body, { maxSize: 10 * 1024 ** 3 });
  const { size } = await store.blob(hash).stat();
  return { hash, size }; // save both with the file name
}

async function send(record: { hash: string; size: number }, res: ServerResponse) {
  const body = await store.getStream(record.hash); // before any header, so a failure can be a 404
  res.setHeader("Content-Length", record.size);
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", "attachment");
  await pipeline(body, res);
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "POST") res.end(JSON.stringify(await save(req)));
    else await send({ hash: String(req.url).slice(1), size: 5 }, res);
  } catch (error) {
    if (res.headersSent) return res.destroy();
    res.statusCode = isStoreError(error) && error.kind === "not_found" ? 404 : 500;
    res.end();
  }
});
await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const answer = await fetch(base, { method: "POST", body: "hello" });
const saved = (await answer.json()) as { hash: string; size: number };
console.log(saved.size); // 5
console.log(await (await fetch(`${base}/${saved.hash}`)).text()); // hello
console.log((await fetch(`${base}/${"0".repeat(64)}`)).status); // 404
server.close();
```

- The temporary folder needs disk space for every upload in progress. `/tmp` is memory on some systems; `TMPDIR` or `tempDir` moves it. `maxSize` stops an upload that runs past a cap, as it fails `invalid_input` before the disk fills.
- Send the saved size as `Content-Length`. The store holds back the last chunk until the hash checks out, so a damaged blob then reaches the client as a broken download, not a complete one.
- Serve files from untrusted users as attachments, as here, so that an HTML or SVG file does not run on your site.

### Serve a store as a handler

`serveStore(store or files, { authorize })` returns a `(request: Request) => Promise<Response>` for Next.js (`export const GET = handler` and the other methods in `app/files/[...path]/route.ts`), Hono (`app.all("/files/*", (c) => handler(c.req.raw))`), Express (bridge Node's request to a web `Request`, mounted before any body parser) and Cloudflare Workers (`{ fetch: handler }`). `authorize` is required and called for every operation (`get`, `list`, `put`, `remove`); return `false` to refuse or `true` or `{ prefix, maxSize, contentTypes }` to allow with limits. Changes from another origin are refused unless `origins` lists it; downloads are attachments by default. With `uploadSecret` and an `s3` store, a browser can send a large file straight to the bucket (`POST ?upload`, `PUT` to the link, `POST ?complete`), and the entry is made only after the server has checked size and hash. Error answers are `{ "error": { "kind", "reason"? } }` and hold no credential or path. Details: [Serve files over HTTP](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md#serve-files-over-http) and [serveStore](https://github.com/clockgrove/grovestore/blob/main/docs/reference.md#servestore).

## Limit what is stored and shared

Set an app's rules once with `withRules(store, { maxSize, types, matchType, names, checks, maxLinkLifeS, forceDownload })` and use the result in place of the store: `put`, `putFile`, `putStream`, `share` and `uploadLink` follow them, and `openFiles` over it checks names and claimed types. A refusal is a `RuleError` (`isRuleError`; a `StoreError` of kind `invalid_input`) whose `rule` is `"size"`, `"type"`, `"name"`, `"check"` or `"link"`; nothing is stored. Content rules run after the bytes are hashed and before any is sent. `put` takes `{ contentType, name }` as claims for the rules. A check gets `{ hash, size, type, head, stream() }` and returns `false` to refuse. `maxLinkLifeS` refuses a longer link instead of shortening it. `detectType(head)` names a type from the first bytes.

Direct browser uploads through `serveStore` (`POST <name>?upload`, then `?complete`) over a `withRules` store, or `openFiles` over one, follow the same rules: the claim is checked before a link is signed, and the bytes and checks before the file entry is written. See [Direct uploads under rules](https://github.com/clockgrove/grovestore/blob/main/docs/reference.md#direct-uploads-under-rules).

### Upload from a browser

`createFileClient({ baseUrl: "/files" })` from `@clockgrove/grovestore/browser` uploads, downloads, lists and removes through a `serveStore` handler. `upload(file, { onProgress, signal })` hashes in a worker, sends no bytes when the server already holds them (only with `serveStore(..., { reuseStored: true })`; otherwise it sends the file) and resolves `{ entry, hash, size, skipped }`. `download(name)` is checked against the ETag hash and fails `hash_mismatch`. Failures are `StoreError`s of the server's kind with `details.status` and `details.reason`. `/react` (`useFileTransfer`, `useFileListing`), `/vue` (the same) and `/svelte` (`fileTransfer`, `fileListing`) wrap it; their peers are `react@^19.3.1`, `vue@^3.5.48` and `svelte@^5.63.0`. Runnable programs: [Upload and show files from a browser](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md#upload-and-show-files-from-a-browser).

## Check for optional methods

`stat` answers from metadata on the built-in stores, without reading the blob (an `https` host that sends no `Content-Length` fails `unsupported`; a custom adapter without `stat` costs a full read). To copy store to store, `stat` the source for the size and pipe `putStream(hash, await source.getStream(hash), { size })`.

`list`, `listEntries`, `remove`, `removeIf`, `share` and `uploadLink` exist only on stores that offer them, so TypeScript marks them optional. Do not assert them with `!`; a different URI would then crash.

| Store         | `list`, `remove` and their guarded forms | `share` | `uploadLink` |
| ------------- | ---------------------------------------- | ------- | ------------ |
| `file`        | yes                                      | no      | no           |
| `s3` (S3, R2) | yes                                      | yes     | yes          |
| `az`          | yes                                      | yes     | no           |
| `gs`          | yes                                      | yes     | no           |
| `vercel-blob` | yes                                      | no      | no           |
| `memory`      | yes                                      | no      | no           |
| `https`       | no                                       | no      | no           |

When an app must work on stores without `share`, stream the blob through its own route instead.

`share(hash, { expiresInS })` returns `{ url, expiresAt, expiresInS, limitedBy? }`. Anyone with the link can read the blob until it expires, so keep it out of logs. Options `contentType` (such as `image/png`), `fileName` and `disposition` (`"inline"` or `"attachment"`) set the headers the link answers with; a `fileName` alone means `attachment`. Any other option, or a malformed one, fails `invalid_input` with `details.option`. A browser shows an inline file from the bucket's origin, where HTML or SVG can run script, so share untrusted uploads with `disposition: "attachment"`, and use `inline` only for trusted content with a fixed safe type, never a type from the uploader and never `text/html` or `image/svg+xml` for user content. The longest life is 604800 seconds, and 43200 seconds on a `gs` store with an `identity` credential. Use the returned `expiresAt`: a temporary credential can shorten the link. On `az` a SAS token cannot share (`forbidden`); an account key or an identity can. A `gs` credential that cannot sign (user credentials from `gcloud auth application-default login`) fails `unsupported`. See [references/cloud-stores.md](references/cloud-stores.md).

### Upload links

`uploadLink(hash, { size, expiresInS })` on an `s3` store returns `{ url, method: "PUT", headers, expiresAt, expiresInS, limitedBy? }` so a browser uploads straight to the bucket. Send exactly `headers` with the body; its `Content-Length` must equal `size`. The link signs the size, no overwrite (`if-none-match: *`) and the SHA-256, but whether the service enforces them differs: AWS S3 does, R2 is expected to, Versity Gateway is tested, other S3-compatible services are unknown. So confirm before you use the blob: when the browser reports it finished, `await store.get(hash)` (or drain `getStream(hash)` for a large blob), and on `hash_mismatch` call `store.remove(hash)` to free the key. Keep your record pending until then. `stat` confirms presence and size, not bytes. With `cacheControl=immutable`, `headers` also carries `cache-control`; it is not signed, so the blob gets it only if the page sends it. The bucket's CORS must allow `PUT` with `if-none-match` and `x-amz-checksum-sha256` (and `cache-control` with that option). `az` and `gs` have no `uploadLink` (`describe()` reports `upload` `unsupported`): a SAS cannot bind size or SHA-256, and Cloud Storage never checks SHA-256. Receive the bytes in your app and `putStream`, or use `s3`. With `conditionalWrites=false` an `s3` store has none either. Keep links out of logs.

## Workers and runtimes with no disk

In Cloudflare Workers, turn on the `nodejs_compat` compatibility flag and import `@clockgrove/grovestore`; Wrangler resolves its `workerd` condition to the core. Other disk-free runtimes import `@clockgrove/grovestore/core`.

- The core registers `https`, `memory` and `s3` (bundle the AWS SDK packages with the Worker for `s3`). Pass your own adapters with `adapters: [...]`. `file`, `az` and `gs` are not in it.
- For a Worker's R2 binding (no S3 keys), pass `adapters: [createR2Adapter(env.BUCKET)]` and open `r2://files/uploads`; `createR2Adapter` and `R2BucketBinding` come from `@clockgrove/grovestore`. Blobs use the `s3` layout. A blob is at most 5 GiB, a request body 100 MB (Free, Pro) to 500 MB (Enterprise), and a Worker has 128 MB of memory: `put` holds a `Blob` in memory, so `putStream` large files and serve with `getStream`. There is no `share` or `uploadLink`; use an `s3` store with R2 keys. See [references/cloud-stores.md](references/cloud-stores.md#r2-binding-in-a-worker).
- Use `put`, `putStream`, `blob(hash)`, `get` and `getStream`. `put` of a stream, `putFile` and `getFile` fail `unsupported` there, with `error.details.operation` naming the method.
- `withStoreFaults`, `runStoreSuite` and `SDK_PACKAGES` are not exported by the core.

## Cloud stores

Read [references/cloud-stores.md](references/cloud-stores.md) before opening an `s3`, `az`, `gs` or `vercel-blob` store. It has the URI forms, the SDK packages to install and the credential answers. Two things surprise people:

- GroveStore never picks up credentials by itself, not even `AWS_ACCESS_KEY_ID`. Pass a credential source, or opening fails `unauthenticated`.
- The vendor SDKs are optional peers. Without them opening fails `unsupported`, and `error.details.install` is the exact command to run.

`vercel-blob://<store id>/<prefix>?access=private|public` (main entry only, not Workers) cannot `share` or `uploadLink`, keeps names with `openFiles` on private stores only, and `list({ after })` does not resume. A public store lets anyone with the URL read a blob and the hash is guessable from the content, so prefer `private`. Details in the reference.

Never put a secret in the store URI. URIs get logged and saved, and the adapters refuse one.

## Handle errors by kind

Every failure is a `StoreError`, except an abort (see below). Branch on `error.kind`, never on message text.

| Kind                | Usual cause and response                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_found`         | No such blob. Answer 404 or try another store.                                                                                                                                     |
| `hash_mismatch`     | The bytes are damaged or are not what the hash claims. Reject them. Do not skip the check. Storing the right bytes again repairs a `file` store; elsewhere, remove the blob first. |
| `invalid_input`     | A bug or bad user input: a hash that is not 64 lowercase hex, a bad URI, a local path that cannot be written, or an upload stream that broke.                                      |
| `unauthenticated`   | No credential source answered, or the store rejected the credential.                                                                                                               |
| `expired`           | The credential lapsed. Get a new one and open the store again.                                                                                                                     |
| `credential_failed` | A source threw, or answered with a kind the store does not take. See `error.cause`.                                                                                                |
| `forbidden`         | The credential may not do this. On `s3`, `details.mayBeAbsent` means the blob may just be missing and the key cannot list.                                                         |
| `unsupported`       | The store lacks the operation, or an SDK package is missing (`details.install`).                                                                                                   |
| `unknown_scheme`    | No adapter for the URI's scheme.                                                                                                                                                   |
| `unavailable`       | A network or service fault. Retrying later is reasonable.                                                                                                                          |

A `putStream` body is read once. To retry, open a new stream.

## Cancel and time out

`put`, `putStream`, `putFile`, `getStream`, `getFile`, `blob(hash).stream()` and `blob(hash).file()` take `onProgress(progress)`, given `{ bytes, total?, skipped? }`. Calls come at most one per 100 ms plus the first and last; a successful call ends with `bytes` equal to `total`. `skipped: true` on a put's last call means the store held the blob already. Keep the callback quick: a callback that throws or rejects has its error dropped and is not called again for that call.

Every method takes a trailing `{ signal }` (`putStream(hash, stream, { size, signal })`, `share(hash, { expiresInS, signal })`, `uploadLink(hash, { size, expiresInS, signal })`). Pass `AbortSignal.timeout(ms)` for a deadline, or an `AbortController`'s signal to cancel. An aborted call rejects with `signal.reason` as given, never a `StoreError`: tell them apart with `signal.aborted` or `isStoreError(error)`. An aborted write leaves nothing under the key; an aborted `getFile` leaves the target untouched; an aborted `getStream` or list ends with the reason. A request that moves no bytes for `idleTimeoutMs` (default `DEFAULT_IDLE_TIMEOUT_MS`, 30 s; set on `openBlobStore` or `StoreRegistry`) fails `unavailable` with `details.timeoutMs`. A transfer that keeps moving bytes is never cut off. `maxGetBytes` (on `openBlobStore` or `StoreRegistry`; a positive safe integer, default no limit) makes `get` fail `unsupported` with `details.operation`, `details.hash` and `details.maxGetBytes` for a larger blob; `getStream`, `getFile` and `getRangeUnverified` are not limited. An `https` store follows up to 20 redirects itself and only to `https` URLs; any other scheme fails `unavailable` with `details.status`, `details.url` and `details.location`. Blocking internal or private addresses stays the caller's job: pass a `fetch` that refuses them.

`await store.describe()` reports who the store acts as and whether each operation is `allowed`, `denied`, `unsupported` or `unknown`. Use it to hide actions in a UI. `unknown` means nothing has shown it yet, not that it is refused.

### Carry a large upload on after a crash

On a store whose `describe().operations.put.resumes` is `true` (`s3`, `az`, `gs`, `memory`), `putFile(path, { onResumeToken })` sends the file in parts and calls `onResumeToken(token)` once, before the first part. Save the token (a small JSON string, no credential). A call that is aborted or fails keeps its parts, so aborting the `signal` pauses. Continue, in this or a later process, with `putFile(path, { resume: token })`: the parts held are checked against the file and only the missing ones are sent. `partSize` (default 8 MiB) sets a new upload's part size; the store raises it to fit.

- A file that changed fails `hash_mismatch` with `details.reason` `"changed"` and stores nothing. A blob already stored resolves its hash. An upload the store dropped fails `not_found` on `s3`: start again without `resume`; on `gs` and `az` the resume sends every part again. A token that is not one of this store's fails `invalid_input` with `details.reason` `"token"`.
- `abandonUpload(token)` removes the parts and resolves whether it did (`false` on `az`, which drops them after a week). It exists only on such a store.
- `file` and `https` do not resume: `resume` and `onResumeToken` fail `unsupported`.

## Check access yourself

A hash is not permission. Anyone who can reach the store and knows a hash can read the blob, so look up your own record of who owns it before you read, share or answer whether it exists. When tenants must not learn about each other, open one store per tenant, each with its own prefix.

## Files with names: `openFiles` or plain hashes

Use plain hashes when your own records hold the hash. Use `openFiles(store)` when a file needs a name, content type, metadata or expiry kept with it: `put` returns an entry with its own `id` and `hash`, and saving a name again adds an entry, never replaces one. `get` takes an id; `byName`, `find({ prefix })`, `find({ pattern })` and `withHash` return every match as an async iterable that fetches pages as you read, so `for await` and `break` when you have enough; `Array.fromAsync` collects all.

A name is at most 900 encoded characters, and fewer where the store's keys or paths are short: on `s3`, `az` and `gs`, 1024 less 109 and the length of `<prefix>/metadata/`, so a long prefix lowers it; on `file`, the platform's longest path (4095 bytes on Linux, 1023 on macOS) less 116 and the length of `<folder>/metadata`, with links followed on macOS when that is longer, and up to 40 less again when the name's last part is shorter than 41 characters. `put` refuses a longer name before it stores the file, with `invalid_input`, `details.reason` `too_long` and `details.maxLength`, the limit for that name in that store; a part over 240 encoded characters gives `details.maxPartLength` (240) instead. Keep prefixes short and folders shallow when names are long.

`put(source, { compress: true })` stores a gzip when it is strictly smaller (`entry.encoding === "gzip"`, `hash` and `size` are the gzip's, `originalHash` and `originalSize` the original's); read the original with `files.read(entry)`, a stream that fails `hash_mismatch` at the end on a mismatch. `getRangeUnverified`, `share`, `get` and other tools on `entry.hash` see gzip bytes, so store without `compress` what you range-read or share. `files.zip(items)` streams names (`"a/b.txt"`, `{ name, path? }`) or `{ hash, path? }` as one ZIP; `files.unzip(blob, { prefix, maxEntries, maxBytes, compress })` stores each file and returns the entries, refusing a path that climbs with `invalid_input` (`details.reason`). Pass a `Blob` (`openAsBlob(path)` on Node); `unzip` and `compress` of a stream need a file system.

`latest(name)` is the only call that chooses. Do not use it when several writers save under one name or when you need a particular save: it goes by write time to the millisecond across machines' clocks. Keep the `id` that `put` returned, or iterate `byName` and read each by id.

`erase(id)` keeps a file written in the last day unless told otherwise; `erase(id, { keepWrittenWithinMs: 0 })` erases at once. It deletes the file only when no other entry uses it and it was not written within `keepWrittenWithinMs` (default one day). Calling `remove`, `erase` or `removeName` again finishes an interrupted removal. A failed `put`, or a removal that stopped after deleting the entry and is not called again, can leave a marker with no entry (and, for a removal, its `metadata/removing/` record), which keeps the file from sweeps and `erase` until `sweep({ checkMarkers: true })` removes it (`delete: true`); that costs one entry read per marker older than `keepWrittenWithinMs`, so leave it off by default. `sweep` reports by default and deletes only with `delete: true`. A file stored with plain `store.put` has no entry, so a delete sweep removes it unless its hash is in `keep`. Backends without records (`https`, a public `vercel-blob` store, third-party adapters lacking `records`) fail `unsupported`. When a person's file must be erased for good, follow [Erase a file for good](https://github.com/clockgrove/grovestore/blob/main/docs/erasure.md): it covers versions, soft delete, locks, upload and share links, shared bytes and fresh files. Costs and limits: [Files with names](https://github.com/clockgrove/grovestore/blob/main/docs/concepts.md#files-with-names).

To move files already in a bucket or folder under names, `files.importOriginals({ prefix })` (`file`, `s3`, `az`, `gs`; else `unsupported`, as it is over a `withRules` store: import on the store inside) reads each object once to hash it, copies it inside the store without uploading, and makes an entry named after its key, leaving the original alone. Keys count from the bucket root; the store's own areas are skipped. It yields findings (`planned` with `dryRun: true`, `imported`, `skipped` when an earlier run finished it, `changed` when the original changed meanwhile, `failed` with its `error`) and never stops for one bad key; run again to retry `changed` and `failed`. Check each entry (read `store.blob(entry.hash)`) before deleting an original yourself, and warn that once the originals are gone the files are no longer at their old keys: they live under `sha256/<hash>` and are read by name through `openFiles`. Recipe: [Bring in a bucket's files by name](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md#bring-in-a-buckets-files-by-name).

## Delete safely

Delete the record first, then check that no other record uses the hash, then call `remove`. An upload of the same bytes whose record is not saved yet is invisible to that check. Where that can happen, hold one lock around "store the bytes and save the record" and the same lock around the delete, or leave deletion to a cleanup job.

In a cleanup job that sweeps unreferenced blobs, an upload can land between the listing and the delete. Use `removeMany` with a `notWrittenAfter` condition, which keeps a blob written after the cutoff:

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore, removeMany } from "@clockgrove/grovestore";
import type { StoreEntry } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const kept = await store.put("still referenced");
const orphan = await store.put("orphan");
await store.put("abandoned");
const referenced = new Set([kept]); // from the app's database

const graceMs = 0; // in production, longer than the slowest upload: a day, say
const cutoff = Date.now() - graceMs;
await new Promise((resolve) => setTimeout(resolve, 50));
// An upload reuses the orphan before its record is saved; refresh makes its write time current.
await store.put("orphan", { refresh: true });

if (!store.listEntries || !store.removeIf) throw new Error(`${store.uri} cannot be swept`);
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

A sweep over many blobs can stop and carry on: `list({ after })` and `listEntries({ after })` yield only hashes greater than `after` (64 lowercase hex), in ascending order, so keep the last hash handled and pass it back. Check `(await store.describe()).operations.list.resumes` first; without it `after` rejects `unsupported`, and a bad `after` rejects `invalid_input`. The `file`, `s3`, `az` and `gs` stores resume; `vercel-blob` does not.

Store with `store.put(source, { refresh: true })` (also on `putStream` and `putFile`) when the bytes may already be held: a held blob's write time becomes current, so a sweep with an earlier cutoff keeps it. Without `refresh`, S3, R2, Azure and Google Cloud Storage leave the first write time, and an upload can reuse an old orphan just before the sweep deletes it; a `file` or `memory` store always makes it current. `refresh` adds a version on a versioned bucket. It does not close the gap between `removeIf`'s check and its delete, so keep the lock or the second check where that matters.

## Test code that uses a store

Use a real `file` store in a temporary folder, or a `memory:` store when the test needs no folder; neither needs a mock and both behave like the others. To test failure paths, wrap the adapter with `withStoreFaults`, which makes chosen calls fail with a chosen kind:

```ts
import { pathToFileURL } from "node:url";
import { fileAdapter, isStoreError, openBlobStore, withStoreFaults } from "@clockgrove/grovestore";

const down = withStoreFaults(fileAdapter, ({ operation }) =>
  operation === "get" ? "unavailable" : undefined,
);
const store = await openBlobStore(pathToFileURL("media").href, { adapters: [down] });
const hash = await store.put("hello");
await store.get(hash).catch((error) => {
  console.log(isStoreError(error) && error.kind); // unavailable
});
```

## Combine stores

`createFallbackAdapter({ stores, write?, olderList? })`, `createCacheAdapter({ origin, cache?, maxBytes, maxBlobBytes? })` and `createTieredAdapter({ first, second, maxFirstBytes | route })` build a `StoreAdapter` over stores you opened. Pass it in `adapters` and open its scheme (`fallback:`, `cache:`, `tiered:`, or your `scheme`). A fallback store reads the next store when one lacks the blob, is unreachable or holds a damaged copy (`write: "all"` by default, or `"first"`); a cache store keeps recent origin blobs in a folder within `maxBytes`; a tiered store sends a blob to one of two stores by size or `route`. Every read is still hash-checked, so a damaged copy is skipped, never served. They offer no `share`, `uploadLink`, `removeIf` or `records`, so `openFiles` cannot use one. Entries are listed from the main store unless `olderList: true`: a copy can lag, so its list may miss new blobs or show removed ones, and a sweep or change pass built on it would remove blobs in use or skip new ones. A cache store always lists from its origin; a tiered store lists both stores merged. Details: [Combine stores](https://github.com/clockgrove/grovestore/blob/main/docs/concepts.md#combine-stores).

## Give an agent the store

`@clockgrove/grovestore/ai-sdk`, `/openai-agents` and `/claude-agent-sdk` give an agent SDK tools over an open store. See [agent tools](references/agent-tools.md) for the three calls, the options, approval per SDK and the warning that stored content is untrusted input to a model.

## Command line and MCP

The `grovestore` command works on a store's named files from a shell: `put`, `get`, `ls`, `find`, `stat`, `cp`, `mv`, `rm`, `share`, `sync`, `import` and `sweep`, each as `grovestore <command> <store-uri> ...`. Output is tab-separated, or JSON Lines with `--json`. `put` and `get` stream through standard input and output with `-`. `rm`, `mv`, `sync --mirror` and `sweep` only show what they would do and exit 5 until `--yes`. A name several files share lists each id and exits 4. `grovestore mcp <store-uri>` serves the agent tools over MCP, read-only unless given `--allow-put`, `--allow-share` or `--allow-remove`. See [the command line](https://github.com/clockgrove/grovestore/blob/main/docs/command-line.md).

## React when files change

`readStoreEvents(notification, { store })` turns an S3, R2, Google Cloud or Azure notification (a queue message, an SNS or Pub/Sub body, a Lambda event, a Queues batch) into `StoreEvent`s: `id`, `action` (`stored` or `removed`), `source`, `time` and the `hash` or `name` that changed. `receiveStoreEvents(request, { store, ... })` does the same for a webhook `Request` after checking an SNS signature or a Pub/Sub token, and sets `reply`, `replyHeaders` or `subscribeUrl` for a handshake. Delivery is at least once and unordered, so skip an `id` you have seen. Setup for each provider is in the [recipe](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md#react-when-files-change).

## Records in your own database

`openFiles` keeps names and metadata in the store. Owners, reference counts and search indexes, and names that must be unique or change in a transaction, belong in your app's database. The recipes keep them in SQLite through `node:sqlite` with no extra dependency. Recipes: [keep a name that points to the latest blob](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#keep-a-name-that-points-to-the-latest-blob), [count references and delete at zero](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#count-references-and-delete-at-zero), [erase one person's files](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#erase-one-persons-files), [keep search chunks beside their source](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#keep-search-chunks-beside-their-source) and [import a file from a drive-style service](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#import-a-file-from-a-drive-style-service).

## Go deeper

- Worked programs (copy between stores, fallback to a copy, read-through cache, tiered stores, hashed uploads, CDN reads): [recipes](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md)
- Observe every call: pass `observer` (on `openBlobStore` or `StoreRegistry`), a synchronous function told a `start` and an `end` event per call (`operation`, `scheme`, `hash`, `bytes`, `durationMs`, `outcome`, `errorKind`); events never hold URIs, credentials or bytes. See the recipes for OpenTelemetry spans and an audit log.
- Erase a file so no readable copy is left: [erasure](https://github.com/clockgrove/grovestore/blob/main/docs/erasure.md)
- Every option and type: [API reference](https://github.com/clockgrove/grovestore/blob/main/docs/reference.md)
- A backend that is not built in: the `grovestore-adapter` skill
- The `grovestore` command and its MCP server: [command line](https://github.com/clockgrove/grovestore/blob/main/docs/command-line.md)
- Git LFS media in a store: the `grovestore-git-lfs` skill
