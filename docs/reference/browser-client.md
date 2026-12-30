# Browser client

`@clockgrove/grovestore/browser` is the client for the routes `serveStore` answers. It runs in a page, bundles no store and no adapter, and needs no framework. Recipe: [Upload and show files from a browser](../recipes/upload-and-show-files-from-a-browser.md). Minified and gzipped, the `browser` entry point bundles to at most 5.6 kB. `test/browser.integration.test.ts` measures it.

`createFileClient(options: FileClientOptions): FileClient`:

| Option | Meaning |
| --- | --- |
| `baseUrl` | Required. The route `serveStore` sits under, such as `"/files"`; a relative one resolves against `location.href` |
| `fetch` | The `fetch` to use; default the global one. With the default in a browser, an upload goes through `XMLHttpRequest` for byte progress |
| `headers` | `HeadersInit`, or a function returning one (or a promise of one), called for every request, for a token |
| `worker` | Hash in a Web Worker when the browser has one; default `true`. Without one, hashing runs on the calling thread |
| `chunkSize` | Bytes hashed per slice; default 4 MiB |

| Method | Does |
| --- | --- |
| `hash(file, { signal?, onProgress? })` | The SHA-256 of a `Blob` or `File` as 64 lowercase hex characters, a slice at a time |
| `upload(file, options?)` | Hashes the file, asks `POST <name>?stored` unless `reuse` is `false`, and sends the bytes with `PUT <name>` when the server does not hold them (or answers 404, 405 or 501). Resolves `{ entry, hash, size, skipped }`; `skipped` is `true` when no bytes were sent. Fails `hash_mismatch` if the entry's hash differs from the file's |
| `download(name, options?)` | `GET <name>`, hashed as it arrives and checked against `options.hash` or the answer's `ETag`; resolves `{ blob, hash, size, contentType }`. A mismatch fails `hash_mismatch`; no hash to check against fails `invalid_input` |
| `list({ prefix?, limit?, signal? })` | `GET <base>/?prefix=&limit=`; resolves `{ entries, truncated }` |
| `remove(name, { signal? })` | `DELETE <name>`; resolves the count of entries removed |

`UploadOptions` is `{ name?, contentType?, signal?, onProgress?, reuse? }`. `name` defaults to a `File`'s name, and an upload without one fails `invalid_input`. Uploads use the first nonempty value from `options.contentType`, the file's type and the client's `Content-Type` header. The reuse check and the byte upload use the same value. If all three are empty or absent, the client sends no type for the file. The entry has no content type unless the store's rules detect one from the bytes. `DownloadOptions` is `{ signal?, onProgress?, hash? }`.

`hashFile(file, { signal?, onProgress?, worker?, chunkSize? }): Promise<string>` is the same hashing without a client.

`TransferProgress` is `{ phase: "hash" | "upload" | "download", loaded: number, total?: number }`, in bytes. An upload reports its `hash` phase first, then `upload`; a skipped upload reports one `upload` event with `loaded` equal to `total`.

## Errors

Before sending a request, `upload` (including stored-byte reuse), `download` and `remove` reject a name with a `.` or `..` part as `invalid_input` with `details.reason` set to `climbs`. An empty part gives `empty`. Dots within a part, as in `.config/report.txt`, are literal.

Every failure is a `StoreError` (also exported, with `isStoreError` and `STORE_ERROR_KINDS`). An error answer takes the server's `kind` and carries `details.status` and, when the server gave one, `details.reason`. A server `internal` answer is not a `StoreErrorKind`, so it becomes `unavailable` with `details.kind: "internal"`. An answer without a readable error body takes its kind from the status: 404 `not_found`, 401 `unauthenticated`, 403 `forbidden`, other 4xx `invalid_input`, the rest `unavailable`. A network failure is `unavailable`. An abort rejects with the signal's reason.

## Transfer and listing state

The browser entry point exports `createTransfer` and `createFileListing`. Call `createTransfer(client)` to track a transfer or `createFileListing(client, options?)` to track a list. Both let a page subscribe to changes and read the latest state. A `Transfer` has `getState()`, `subscribe(listener)` (returns an unsubscribe function), `upload`, `download`, `cancel()` and `reset()`; its `upload` and `download` never reject and resolve `undefined` on failure or cancel. `TransferState` is `{ status, progress?, upload?, download?, error? }`, where `status` is `idle`, `hashing`, `uploading`, `downloading`, `done`, `error` or `cancelled`. A new transfer cancels the one running. A `FileListing` has `getState()` (`{ entries, truncated, loading, error? }`), `subscribe` and `refresh()`.
