# Browser client

`@clockgrove/grovestore/browser` is the client for the routes `serveStore` answers. It runs in a page, bundles no store and no adapter, and needs no framework. Recipe: [Upload and show files from a browser](../recipes/upload-and-show-files-from-a-browser.md). Minified and gzipped, the `browser` entry point bundles to at most 5.6 kB; the `react`, `vue` and `svelte` entry points add about 0.2 kB to that, their framework not counted. `test/browser.integration.test.ts` measures both.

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

## Framework entry points

Each entry point re-exports everything from `browser`. The framework is an optional peer dependency; install the one you use:

- `react`: `npm install react@^19.3.1`
- `vue`: `npm install vue@^3.5.48`
- `svelte`: `npm install svelte@^5.63.0`

| Entry | Exports | Peer |
| --- | --- | --- |
| `@clockgrove/grovestore/react` | `useFileTransfer(client)` returns `{ state, upload, download, cancel, reset }`; `useFileListing(client, { prefix?, limit? })` returns the listing state and `refresh` | `react@^19.3.1` |
| `@clockgrove/grovestore/vue` | The same two functions, with `state` a read-only ref; stopping the effect scope cancels the transfer | `vue@^3.5.48` |
| `@clockgrove/grovestore/svelte` | `fileTransfer(client)`, a store of the transfer with `upload`, `download`, `cancel` and `reset`; `fileListing(client, options?)`, a store with `refresh` | `svelte@^5.63.0` |

`createTransfer(client)` and `createFileListing(client, options?)` are the framework-free state they share, exported from `browser`. A `Transfer` has `getState()`, `subscribe(listener)` (returns an unsubscribe function), `upload`, `download`, `cancel()` and `reset()`; its `upload` and `download` never reject and resolve `undefined` on failure or cancel. `TransferState` is `{ status, progress?, upload?, download?, error? }`, where `status` is `idle`, `hashing`, `uploading`, `downloading`, `done`, `error` or `cancelled`. A new transfer cancels the one running. A `FileListing` has `getState()` (`{ entries, truncated, loading, error? }`), `subscribe` and `refresh()`.
