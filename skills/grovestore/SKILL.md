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

- **Decide where the record lives.** `put` on a store keeps bytes only and returns their hash. When the app has a database, save the hash there with the file's name, type and owner. When it has none, `openFiles(store)` keeps a name, content type, metadata and expiry in the store itself. See [Files with names](references/names.md).
- **An edit is a new hash.** Store the new bytes, then update the record. There is no overwrite.
- **Equal files share one blob.** Two records can point at the same hash, so deleting one record must not delete the blob while another needs it. See [Delete safely](references/delete.md).

`parseHash(text)` turns uppercase hex, `sha256:<hex>` or `sha256-<base64>` (the integrity form other tools print) into the store's lowercase hex hash. Malformed input fails `invalid_input`. Store methods take only the lowercase form, so convert before the call.

## Pick a method

| You have | Use | Memory |
| --- | --- | --- |
| a file on disk | `putFile(path)`, or `put(file)` for a `Blob` | flat |
| a string or small bytes in memory | `put(text)`, `put(bytes)` | the whole blob |
| a stream, with its hash and size known | `putStream(hash, stream, { size })` | flat |
| a stream whose hash you do not know | `put(stream, { maxSize?, tempDir? })` | flat; needs disk in `tempDir` |
| a hash, and want a file | `blob(hash).file(path)`, `getFile(hash, path)` | flat |
| a hash, and want to pipe it | `blob(hash).stream()`, `getStream(hash)` | flat |
| a hash, and want only part of it | `getRangeUnverified?(hash, { offset, length? })` | flat |
| a hash, and want text or JSON | `blob(hash).text()`, `blob(hash).json()` | the whole blob |
| a hash, and want small bytes | `blob(hash).bytes()`, `get(hash)` | the whole blob |
| a hash, and want its size | `stat(hash)`: `{ size, modifiedAt? }` | none |
| many files to store | `putFiles(store, paths)` | flat |
| many hashes to write to files | `getFiles(store, [{ hash, path }])` | flat |
| many hashes to check | `hasMany(store, hashes)` | flat |
| many hashes to remove | `removeMany(store, hashes, { condition? })` | flat |
| a second store to bring up to date | `syncStores(source, target, { mirror?, dryRun? })` | grows with the number of entries and blobs |

`az`, `gs`, `s3`, `vercel-blob`, `file` and `memory` stores take writes. An `https` store is read only.

`store.blob(hash)` makes no request until you call a read on it: `bytes()`, `text()`, `json<T>()`, `blob()`, `stream()`, `file(path)`, `stat()`, `exists()`, and `share` and `remove` where the store has them. Every read is checked against the hash. `text()` and `json()` fail `invalid_input` with `details.reason` `"not_utf8"` or `"not_json"` when the bytes are not UTF-8 or JSON. `put` takes a string, `Uint8Array`, `ArrayBuffer`, `Blob`, `File` or web stream and returns only the hash; `maxSize` caps any of them.

`store.readonly()` is a frozen view with `get`, `has`, `stat`, `getStream`, `getFile`, `blob`, `list` and the like, and no `put`, `putStream`, `putFile`, `remove`, `removeIf`, `share` or `uploadLink`, in the types and at run time. Pass it to code that serves reads. Its `describe()` says `readonly: true`.

A `file` store removes temporary files (`.<hash>.<uuid>.tmp` in `sha256`) more than 1 hour old on a write, which clears a killed writer's leftovers; a running write keeps its file fresh.

Streams are web `ReadableStream`s. `pipeline` from `node:stream/promises` takes one directly as a source. For a Node stream going into `putStream`, use `Readable.toWeb` from `node:stream`. `Readable.fromWeb` may need a cast to the `ReadableStream` type of `node:stream/web` when the DOM types are loaded.

`getRangeUnverified` is not checked against the hash (the name says so); only a whole read is verified. Check that the method exists before calling it. `getStream` can only tell that bytes are wrong at the end, so it errors there instead of closing. Anything written from it is good only after a clean end. Move bytes with `pipeline` from `node:stream/promises`, which passes the error on and destroys the destination, rather than reading chunks and ignoring the failure.

## Check for optional methods

`stat` answers from metadata on the built-in stores, without reading the blob (an `https` host that sends no `Content-Length` fails `unsupported`; a custom adapter without `stat` costs a full read). To copy store to store, `stat` the source for the size and pipe `putStream(hash, await source.getStream(hash), { size })`.

`list`, `listEntries`, `remove`, `removeIf`, `share` and `uploadLink` exist only on stores that offer them, so TypeScript marks them optional. Do not assert them with `!`; a different URI would then crash.

| Store | `list`, `remove` and their guarded forms | `share` | `uploadLink` |
| --- | --- | --- | --- |
| `file` | yes | no | no |
| `s3` (S3, R2) | yes | yes | yes |
| `az` | yes | yes | no |
| `gs` | yes | yes | no |
| `vercel-blob` | yes | no | no |
| `memory` | yes | no | no |
| `https` | no | no | no |

When an app must work on stores without `share`, stream the blob through its own route instead.

`await store.describe()` reports who the store acts as and whether each operation is `allowed`, `denied`, `unsupported` or `unknown`. Use it to hide actions in a UI. `unknown` means nothing has shown it yet, not that it is refused.

## Cloud stores

Read [references/cloud-stores.md](references/cloud-stores.md) before opening an `s3`, `az`, `gs` or `vercel-blob` store. It has the URI forms, the SDK packages to install and the credential answers. Two things surprise people:

- GroveStore never picks up credentials by itself, not even `AWS_ACCESS_KEY_ID`. Pass a credential source, or opening fails `unauthenticated`.
- The vendor SDKs are optional peers. Without them opening fails `unsupported`, and `error.details.install` is the exact command to run.

Never put a secret in the store URI. URIs get logged and saved, and the adapters refuse one.

`vercel-blob://<store id>/<prefix>?access=private|public` (main entry only, not Workers) cannot `share` or `uploadLink`, keeps names with `openFiles` on private stores only, and `list({ after })` does not resume. A public store lets anyone with the URL read a blob and the hash is guessable from the content, so prefer `private`. Details in the reference.

## Handle errors by kind

Every failure is a `StoreError`, except an abort (see [cancel and time out](references/cancel-and-resume.md#cancel-and-time-out)). Branch on `error.kind`, never on message text.

| Kind | Usual cause and response |
| --- | --- |
| `not_found` | No such blob. Answer 404 or try another store. |
| `hash_mismatch` | The bytes are damaged or are not what the hash claims. Reject them. Do not skip the check. Storing the right bytes again repairs a `file` store; elsewhere, remove the blob first. |
| `invalid_input` | A bug or bad user input: a hash that is not 64 lowercase hex, a bad URI, a local path that cannot be written, or an upload stream that broke. |
| `unauthenticated` | No credential source answered, or the store rejected the credential. |
| `expired` | The credential lapsed. Get a new one and open the store again. |
| `credential_failed` | If a source threw, check `error.cause`. For a wrong credential kind, check `error.details.kind` and `accepts`. An invalid `expiresAt` gives `store`, `operation` and `identity` in `error.details`, with no `source` or `error.cause`. |
| `forbidden` | The credential may not do this. On `s3`, `details.mayBeAbsent` means the blob may just be missing and the key cannot list. |
| `unsupported` | The store lacks the operation, or an SDK package is missing (`details.install`). |
| `unknown_scheme` | No adapter for the URI's scheme. |
| `unavailable` | A network or service fault. Retrying later is reasonable. |

A `putStream` body is read once. To retry, open a new stream.

## Check access yourself

A hash is not permission. Anyone who can reach the store and knows a hash can read the blob, so look up your own record of who owns it before you read, share or answer whether it exists. When tenants must not learn about each other, open one store per tenant, each with its own prefix.

## Read the file for your task

The type declarations give signatures. These files give what they cannot: limits, risks and the order to do things in. Read the one that matches before you write the code.

- [Give an agent the store](references/agent-tools.md): tools for the AI SDK, OpenAI Agents SDK and Claude Agent SDK, with approval. Stored content is untrusted input to a model.
- [Upload from a browser](references/browser.md): a client for a `serveStore` route, with progress, and its React, Vue and Svelte forms.
- [Many files at once, and two stores in step](references/bulk-and-sync.md): `putFiles`, `getFiles`, `hasMany`, `removeMany`, `runMany` and `syncStores`.
- [Progress, deadlines and resumed uploads](references/cancel-and-resume.md): `onProgress`, `signal`, idle timeouts, `maxGetBytes` and resume tokens.
- [Cloud stores](references/cloud-stores.md): URI forms, SDK packages, credentials and limits for S3, R2, Azure, Google Cloud and Vercel Blob.
- [Combine stores](references/combine-stores.md): fallback, cache and tiered stores.
- [Command line and MCP](references/command-line.md): the `grovestore` command and its MCP server.
- [Records in your own database](references/database.md): one name that several writers update without losing a change, owners, reference counts and search indexes.
- [Delete safely](references/delete.md): read this before you remove or sweep anything: equal files share one blob.
- [React when files change](references/events.md): bucket notifications and webhooks.
- [Limit what is stored and shared](references/limits.md): size, type, name and link rules with `withRules`.
- [Share links and upload links](references/links.md): what each link permits, and what to confirm after a browser upload.
- [Files with names](references/names.md): `openFiles`: names, metadata, expiry, compression, ZIPs, erasing, sweeping and importing.
- [Accept uploads and serve them over HTTP](references/serve.md): a safe upload and download route, and `serveStore` for Next.js, Hono, Express and Workers.
- [Test code that uses a store](references/testing.md): real stores in tests, and forced failures.
- [Workers and runtimes with no disk](references/workers.md): what the core entry has, and R2 bindings.

## Go deeper

- Worked programs (copy between stores, fallback to a copy, read-through cache, tiered stores, hashed uploads, CDN reads): [recipes](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md)
- Observe every call: pass `observer` (on `openBlobStore` or `StoreRegistry`), a synchronous function told a `start` and an `end` event per call (`operation`, `scheme`, `hash`, `bytes`, `durationMs`, `outcome`, `errorKind`); events never hold URIs, credentials or bytes. See the recipes for OpenTelemetry spans and an audit log.
- Erase a file so no readable copy is left: [erasure](https://github.com/clockgrove/grovestore/blob/main/docs/erasure.md)
- Every option and type: [API reference](https://github.com/clockgrove/grovestore/blob/main/docs/reference.md)
- A backend that is not built in: the `grovestore-adapter` skill
- The `grovestore` command and its MCP server: [command line](https://github.com/clockgrove/grovestore/blob/main/docs/command-line.md)
- Git LFS media in a store: the `grovestore-git-lfs` skill
