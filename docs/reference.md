# API reference

Everything `@clockgrove/grovestore` exports. The package is ESM only and ships its own type declarations. For the ideas behind these see [Concepts](concepts.md).

- [Exports](#exports)
- [openBlobStore](#openblobstore)
- [BlobStore](#blobstore)
- [Put sources](#put-sources)
- [BlobHandle](#blobhandle)
- [ReadonlyBlobStore](#readonlyblobstore)
- [StoreDescription](#storedescription)
- [StoreError](#storeerror)
- [StoreRegistry](#storeregistry)
- [parseHash](#parsehash)
- [Bulk calls](#bulk-calls)
- [Keeping two stores in step](#keeping-two-stores-in-step)
- [Credential types](#credential-types)
- [serveStore](#servestore)
- [Adapter types](#adapter-types)
- [Built-in adapters](#built-in-adapters)
- [runStoreSuite](#runstoresuite)
- [withStoreFaults](#withstorefaults)
- [Versioning](#versioning)

## Exports

| Export                     | Kind     | What it is                                                                                                           |
| -------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `openBlobStore`            | function | Opens a store by URI with the built-in adapters plus any you pass                                                    |
| `StoreRegistry`            | class    | A reusable set of adapters and credential sources that opens stores                                                  |
| `StoreError`               | class    | The error every store call throws                                                                                    |
| `isStoreError`             | function | `true` when a value is a `StoreError`                                                                                |
| `parseHash`                | function | Reads a hash written as hex, `sha256:<hex>` or `sha256-<base64>` and returns the store's 64 lowercase hex form       |
| `STORE_ERROR_KINDS`        | constant | Every `StoreErrorKind`, in a fixed order                                                                             |
| `STORE_OPERATIONS`         | constant | `["put", "get", "has", "list", "remove", "share", "upload"]`                                                         |
| `DEFAULT_IDLE_TIMEOUT_MS`  | constant | `30000`: how long a request may move no bytes before it fails                                                        |
| `fileAdapter`              | adapter  | The built-in `file` adapter                                                                                          |
| `httpsAdapter`             | adapter  | The built-in `https` adapter                                                                                         |
| `memoryAdapter`            | adapter  | The built-in `memory` adapter                                                                                        |
| `azAdapter`                | adapter  | The built-in `az` adapter                                                                                            |
| `gsAdapter`                | adapter  | The built-in `gs` adapter                                                                                            |
| `s3Adapter`                | adapter  | The built-in `s3` adapter                                                                                            |
| `openFiles`                | function | Opens named files with content type, metadata and expiry over a store whose backend keeps records                    |
| `serveStore`               | function | Turns a store or its files into a `Request` to `Response` handler that refuses every call `authorize` does not allow |
| `createS3Adapter`          | function | Builds an `s3` adapter with a custom SDK request handler                                                             |
| `createR2Adapter`          | function | Builds an `r2` adapter over a Worker's R2 binding (`R2BucketBinding`)                                                |
| `SDK_PACKAGES`             | constant | Optional SDK packages and version ranges by scheme and credential kind                                               |
| `DEFAULT_BULK_CONCURRENCY` | constant | `8`: how many calls a bulk call runs at once                                                                         |
| `runMany`                  | function | Runs your own per-input work over many inputs, a bounded number at a time                                            |
| `putFiles`                 | function | Stores many files with `putFile` and yields each hash                                                                |
| `getFiles`                 | function | Writes many blobs to files with `getFile`                                                                            |
| `hasMany`                  | function | Checks many hashes with `has`                                                                                        |
| `removeMany`               | function | Removes many blobs with `remove` or `removeIf`                                                                       |
| `syncStores`               | function | Copies one store's blobs and named files to another, and with `mirror` removes what the source lacks                 |
| `runStoreSuite`            | function | Runs the conformance checks against an adapter                                                                       |
| `withStoreFaults`          | function | Wraps an adapter so chosen calls fail with a chosen error kind                                                       |

Types: `AdapterContext`, `AuthKind`, `Authorize`, `BackendShareOptions`, `BlobHandle`, `BlobStat`, `BlobStore`, `BulkInputs`, `BulkOptions`, `BulkResult`, `BulkWorkOptions`, `ByteRange`, `CallOptions`, `CredentialAnswer`, `CredentialKind`, `CredentialRequest`, `CredentialSource`, `EraseOptions`, `EraseResult`, `FaultCall`, `FileEntry`, `FilePutOptions`, `FileQuery`, `FileRef`, `FileStore`, `FileTarget`, `HashInput`, `LearnedBy`, `ListOptions`, `OpenBlobStoreOptions`, `OperationReport`, `OperationState`, `OutgoingPart`, `PartUpload`, `ProgressCallback`, `PutFileOptions`, `PutFilesOptions`, `PutOptions`, `PutSource`, `PutSourceOptions`, `PutStreamOptions`, `R2BucketBinding`, `RangeRead`, `ReadOptions`, `ReadonlyBlobHandle`, `ReadonlyBlobStore`, `RemoveCondition`, `RemoveManyOptions`, `RemoveResult`, `RemoveTarget`, `ServeCall`, `ServeGrant`, `ServeOperation`, `ServeOptions`, `ShareDisposition`, `ShareOptions`, `SharedLink`, `StoreAdapter`, `StoreBackend`, `StoreCallEnd`, `StoreCallEvent`, `StoreCallOperation`, `StoreCallStart`, `StoreDescription`, `StoreEntry`, `StoreErrorKind`, `StoreObserver`, `StoreOperation`, `StoreRegistryOptions`, `StoreSuiteCheck`, `StoreSuiteOptions`, `StoreSuiteReport`, `StoredPart`, `StreamSource`, `SweepFinding`, `SweepOptions`, `SyncOptions`, `SyncPlan`, `SyncResult`, `TransferProgress`, `UploadLink`, `UploadLinkOptions`, `Versioning`, `WriteIdentity`.

For `s3`, `az` and `gs`, `SDK_PACKAGES[scheme].base` lists the packages needed to open a store. Each entry has a package `name` and a `version` expressed as a caret range. The `identity` property on each scheme and `SDK_PACKAGES.s3.profile` each give one additional package in the same format for that credential kind. See [storage SDK installs](adapters.md) and [credential SDK installs](concepts.md#profiles-and-platform-identities).

## openBlobStore

```ts
import type { BlobStore, OpenBlobStoreOptions } from "@clockgrove/grovestore";

declare function openBlobStore(uri: string, options?: OpenBlobStoreOptions): Promise<BlobStore>;
```

Builds a registry with the built-in adapters, adds the options and opens `uri`.

| Option              | Type                 | Default        | Effect                                                                                                                         |
| ------------------- | -------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `adapters`          | `StoreAdapter[]`     | none           | Registered after the built-ins; one with a built-in's scheme replaces it                                                       |
| `credentialSources` | `CredentialSource[]` | none           | Asked in this order; the first answer wins                                                                                     |
| `fetch`             | `typeof fetch`       | global `fetch` | The HTTP client adapters use (`https` does)                                                                                    |
| `idleTimeoutMs`     | `number`             | `30000`        | How long a request may send and receive no bytes; a positive finite number ([timeouts](concepts.md#cancellation-and-timeouts)) |
| `maxGetBytes`       | `number`             | no limit       | The largest blob `get` reads into memory; a positive safe integer ([limits](concepts.md#limiting-get-size))                    |
| `observer`          | `StoreObserver`      | none           | Told when each call on the store starts and ends ([events](#store-call-events))                                                |

Fails `invalid_input` when `uri` cannot be parsed or its adapter refuses it, `unknown_scheme` when no adapter serves its scheme, and with whatever the adapter's `open` raises (an `s3` store fails `unsupported` without its SDK and `unauthenticated` without a credential).

## BlobStore

What `openBlobStore` and `StoreRegistry.open` return. Every hash is 64 lowercase hex characters; any other value fails `invalid_input` before the adapter is reached.

Every method takes a trailing `options?: CallOptions`, which is `{ signal?: AbortSignal }`; `putStream`'s `{ size, refresh? }`, the put methods' `{ refresh? }`, `share`'s `{ expiresInS }` and `uploadLink`'s `{ size, expiresInS }` carry `signal` too. `list` and `listEntries` take `ListOptions`, which is `CallOptions & { after?: string }`. Aborting the signal rejects the call with `signal.reason` as given, and ends a `list` or `listEntries` iteration and errors a `getStream` stream with it. See [Errors](#storeerror) for telling an abort from a failure.

| Member                                                                         | Result                                                                                                                                                                                                                                                                                           | Errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uri`                                                                          | the URI the store was opened with, without username or password                                                                                                                                                                                                                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `describe(options?)`                                                           | a [`StoreDescription`](#storedescription)                                                                                                                                                                                                                                                        | `unavailable`, or what the adapter raises                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `put(source, { maxSize?, tempDir?, refresh?, onProgress?, signal? })`          | the hash of `source`: a string (stored as UTF-8), `Uint8Array`, `ArrayBuffer`, `Blob` or `File`, or a web `ReadableStream<Uint8Array>` of unknown size (a [`PutSource`](#put-sources)); putting the same bytes again keeps one copy; `refresh: true` also makes a held blob's write time current | `invalid_input` when `source` is none of those, when it is longer than `maxSize`, or for a stream that breaks; `unavailable` when a stream's temporary file cannot be written; `unsupported`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                    |
| `blob(hash)`                                                                   | a [`BlobHandle`](#blobhandle) for `hash`; no request is made                                                                                                                                                                                                                                     | `invalid_input` for a malformed hash, thrown at once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `readonly()`                                                                   | a [`ReadonlyBlobStore`](#readonlyblobstore) over the same store                                                                                                                                                                                                                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `get(hash, options?)`                                                          | the bytes, verified                                                                                                                                                                                                                                                                              | `invalid_input`, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unsupported` (over `maxGetBytes`), `unavailable` (also a refused `https` redirect)                                                                                                                                                                                                                                                                                                                                                                                                          |
| `has(hash, options?)`                                                          | `true` or `false`                                                                                                                                                                                                                                                                                | `invalid_input`, `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `stat(hash, options?)`                                                         | a [`BlobStat`](#blobstat): `{ size, modifiedAt? }`, answered from metadata without reading the blob                                                                                                                                                                                              | `invalid_input`, `not_found`, `unsupported` (an `https` host that sends no `Content-Length`), `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `putStream(hash, stream, { size, refresh?, onProgress?, signal? })`            | `hash`, once `stream` (a web `ReadableStream<Uint8Array>` of exactly `size` bytes) is stored                                                                                                                                                                                                     | `invalid_input` for a bad hash, size or stream, or a stream that breaks; `hash_mismatch` when the bytes or count differ (nothing is stored); `unsupported`; `unavailable` when the adapter needs to restart and the stream cannot be read again; `forbidden`                                                                                                                                                                                                                                                                                                                |
| `getStream(hash, options?: ReadOptions)`                                       | a web `ReadableStream<Uint8Array>` that errors `hash_mismatch` at its end when the bytes differ                                                                                                                                                                                                  | `invalid_input`, `not_found`, `unauthenticated`, `forbidden`, `unavailable` before it returns; `hash_mismatch` or `unavailable` on the stream                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `getRangeUnverified?(hash, { offset, length? }, options?)`                     | a web `ReadableStream<Uint8Array>` of just that range, **not checked against the hash**; past the end it stops at the end, and an offset at or past the end (or any range of an empty blob) gives an empty stream                                                                                | `invalid_input` when `offset` is not a non-negative integer or `length` is not a positive integer, `not_found` (before it returns), `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                           |
| `putFile(path, PutFileOptions?)`                                               | the hash of the file, which is stored; with `resume`, the hash of the file whose upload the token names                                                                                                                                                                                          | `invalid_input` when the file cannot be read, for a bad `partSize` or for a `resume` that is not a token of this store (`details.reason` `"token"`); `unsupported` (also where there is no file system, and for `resume` or `onResumeToken` on a store whose `describe().operations.put.resumes` is not `true`); `not_found` when a resumed upload is gone and the store can tell (`s3`; `gs` and `az` send every part again); `hash_mismatch` when the file changes while it is sent, or since the upload began (`details.reason` `"changed"`); `forbidden`, `unavailable` |
| `abandonUpload?(token, options?)`                                              | `true` when the upload's stored parts were removed, `false` when the store keeps them (`az`); present only where `describe().operations.put.resumes` is `true`                                                                                                                                   | `invalid_input` for a token that is not one of this store's (`details.reason` `"token"`); `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `getFile(hash, path, options?: ReadOptions)`                                   | nothing; the verified blob is at `path`, which is replaced if it exists; a body that breaks part-way is resumed from the byte reached when the store offers range reads. On failure `path` is untouched and no temporary file stays                                                              | `invalid_input`, also when `path` cannot be written, `unsupported` where there is no file system, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                               |
| `list?(options?: ListOptions)`                                                 | an async iterable of hashes in ascending order; with `after`, only the hashes greater than it                                                                                                                                                                                                    | `invalid_input` when `after` is not 64 lowercase hex characters, `unsupported` for `after` on a store whose `describe().operations.list.resumes` is not `true`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                  |
| `listEntries?(options?: ListOptions)`                                          | an async iterable of [`StoreEntry`](#guarded-removal) values, in the same order and with the same `after`                                                                                                                                                                                        | the same as `list`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `removeIf?(hash, condition, options?)`                                         | a [`RemoveResult`](#guarded-removal)                                                                                                                                                                                                                                                             | `invalid_input`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `remove?(hash, options?)`                                                      | `true` when a blob was removed, `false` when there was none                                                                                                                                                                                                                                      | `invalid_input`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `share?(hash, { expiresInS, contentType?, fileName?, disposition?, signal? })` | a `SharedLink`: a URL another party can read the blob from until it expires                                                                                                                                                                                                                      | `invalid_input` for a bad hash or an `expiresInS` that is not a positive integer or exceeds the store's `maxExpiresInS`, or for an unknown option or a malformed `contentType`, `fileName` or `disposition` (`details.option` names it); `unsupported` when the store cannot set them; `not_found`, `unauthenticated`, `expired`, `forbidden`, `unavailable`                                                                                                                                                                                                                |
| `uploadLink?(hash, { size, expiresInS, signal? })`                             | an `UploadLink`: a URL, method and headers another party can `PUT` exactly `size` bytes of the blob with, until it expires                                                                                                                                                                       | `invalid_input` for a bad hash, a `size` that is not a non-negative safe integer, or an `expiresInS` that is not a positive integer or exceeds the store's `maxExpiresInS`; `unauthenticated`, `expired`, `forbidden`, `unavailable`                                                                                                                                                                                                                                                                                                                                        |

A store that uses credentials (`az`, `gs` or `s3`) can also fail any call with `unauthenticated`, `expired` or `credential_failed` when its credential is rejected, lapses or cannot be renewed, and with any `StoreError` a credential source raises.

An aborted `put`, `putStream` or `putFile` leaves nothing under the key and no temporary file (a resumable `putFile` keeps its stored parts, [below](#resumable-uploads)); an `s3` multipart upload is aborted and a `gs` resumable session cancelled, and `az` commits no block list. If the store had already committed the write when the abort landed, the call resolves with the hash. Finding that out and cleaning up gets about one second after the abort; a write that has not settled by then rejects with the abort's reason, so a server that stopped answering cannot hold the aborted call open. An aborted `getFile` leaves `path` untouched.

### Progress

`put`, `putStream`, `putFile`, `getStream`, `getFile`, `blob(hash).stream()` and `blob(hash).file()` take an optional `onProgress: ProgressCallback`, a function of `TransferProgress`, which is `{ bytes, total?, skipped? }`. The read methods take `ReadOptions`, which is `CallOptions & { onProgress? }`.

- `bytes` never goes down and never passes `total`. A call that succeeds ends with one last call where `bytes` equals `total` equals the blob's size; an empty blob gets `{ bytes: 0, total: 0 }`. A failed or aborted call gets no last call.
- `total` is on every call of `putStream`, `putFile` and `put` of bytes, a string, an `ArrayBuffer` or a `Blob`. `put` of a stream has no `total` while it reads the stream into its temporary file (`bytes` is what it read so far); the last call gives it. `getStream` and `getFile` give `total` only on the last call.
- When a backend restarts a write (a retried part), `bytes` holds until the retry passes it. A `getFile` that resumes a broken body carries on from the byte it had reached.
- `skipped: true` on the last call of a put means the store already held the blob and wrote nothing (a small blob may have been sent before the store said so); that call has `bytes` and `total` equal to the size. `memory` writes a held blob again, so it reports a real transfer. `file`, `s3`, `az` and `gs` report `skipped` for a held blob, unless `refresh` makes them write it again.
- Calls come at most one per 100 ms, plus the first and the last, so a large blob makes about ten a second at most.
- The callback runs inside the transfer, so keep it quick. A callback that throws, or returns a promise that rejects, has its error dropped: the transfer goes on and ends as it would have, and that callback is not called again for that call. The returned value is never awaited.

### Resumable uploads

`putFile` takes `PutFileOptions`, which is `PutOptions & { onResumeToken?, resume?, partSize? }`, on a store whose `describe().operations.put.resumes` is `true` (`memory`, `s3`, `az` and `gs`). It sends the file in parts that the store keeps until the call completes.

- `onResumeToken(token)` is called once with a token before any part is sent. The token is a small JSON string `{ v, store, hash, size, partSize, id }` with the store's public URI and no credential. A callback that throws or rejects is ignored.
- `resume: token` continues that upload of the same file, in this process or a later one. The store reads the file, checks the parts it holds against it and sends only the missing ones. A token of another store, or one that is not a token, fails `invalid_input` with `details.reason` `"token"`.
- `partSize` is the bytes of each part of a new upload, a positive safe integer, default 8 MiB; the store raises it to its smallest part and to fit its most parts, and a file that needs parts over the largest fails `invalid_input`. A resume uses the part size in the token.
- A call that is aborted or fails keeps its parts, so aborting the `signal` pauses the upload. The blob appears under its hash only when the parts are joined at the end.
- A file that changed since the upload began fails `hash_mismatch` with `details.reason` `"changed"` and stores nothing under the hash. A stored part whose size or checksum differs from the file's part is not reused: it is sent again. A resume of a blob already stored resolves its hash. A resume of an upload the store no longer has fails `not_found` where the store can tell (`s3`); on `gs` and `az`, which cannot tell it from an upload with no part stored yet, it sends every part again.
- `onProgress` counts the parts already stored as sent, and a resumed upload of a held blob reports `skipped`.
- `abandonUpload(token, options?)` removes an upload's stored parts and resolves whether it did. It resolves `false` without a call where `describe().operations.put.removesParts` is `false`: `az` cannot remove uncommitted blocks. `file` and `https` stores do not resume uploads.

[Carry a large upload on after a crash](recipes.md#carry-a-large-upload-on-after-a-crash) is the whole flow.

### Put sources

`put` takes a `PutSource`: a `string` (stored as its UTF-8 bytes), a `Uint8Array`, an `ArrayBuffer`, a `Blob` or `File`, or a web `ReadableStream<Uint8Array>` whose length and hash are not known yet. It returns only the hash; `store.blob(hash).stat()` gives the size. `put(bytes: Uint8Array, options?: PutOptions)` works as before. `PutSourceOptions` is `{ maxSize?, tempDir?, refresh?, onProgress?, signal? }`.

- `maxSize` applies to every source: a source longer than it fails `invalid_input` with `details.maxSize` and "The source is longer than maxSize", and nothing is stored. It is a whole number of bytes. A stream is cancelled as soon as it passes the cap.
- A `Blob` or `File` is hashed from `blob.stream()` and sent from it again, so it is not held in memory.
- On Node a stream waits in a temporary file `.<uuid>.tmp` in `tempDir` (default `os.tmpdir()`) while it is hashed, then is sent the way `putFile` does, so memory stays flat; a custom backend with only `put` receives one buffer. The call needs up to the stream's size free in `tempDir` until it settles (a file store needs the same again in its own folder). Nothing appears under a key unless the write succeeded, and the temporary file is removed whether the call succeeds, fails or is aborted. An aborted call rejects with the signal's reason. A `tempDir` that is bad fails `invalid_input`; a temporary file that cannot be written fails `unavailable` with `details.code` (`"ENOSPC"` when the disk is full).
- Through the core entry (below) there is no file system, so `put` of a stream fails `unsupported` with `details.operation` `"put"` before it reads the stream, rather than hold it in memory. Pass bytes or a `Blob`, or call `putStream` when the hash and size are known.

See [Store a stream whose hash is not known yet](recipes.md#store-a-stream-whose-hash-is-not-known-yet).

### BlobHandle

`store.blob(hash)` returns a handle for one blob and makes no request. Every read is checked against the hash and fails `hash_mismatch` when the bytes differ. Each method takes `{ signal }`.

| Member                       | Result                                                                    |
| ---------------------------- | ------------------------------------------------------------------------- |
| `hash`                       | the hash, in its 64 lowercase hex form                                    |
| `bytes()`                    | a `Uint8Array`, as `get` does                                             |
| `text()`                     | the bytes decoded as UTF-8                                                |
| `json<T>()`                  | the bytes parsed as JSON, as `T`                                          |
| `blob()`                     | a `Blob` holding the bytes                                                |
| `stream(options?)`           | a web `ReadableStream<Uint8Array>`, as `getStream` does                   |
| `file(path, options?)`       | nothing; the verified blob is at `path`, as `getFile` does                |
| `stat()`                     | a [`BlobStat`](#blobstat)                                                 |
| `exists()`                   | `true` or `false`, as `has` does                                          |
| `share(options)`, `remove()` | as the store's `share` and `remove`; present only when the store has them |

`text()` fails `invalid_input` with `details.reason` `"not_utf8"` ("The blob is not valid UTF-8 text") and `json()` with `details.reason` `"not_json"` ("The blob is not valid JSON") when the bytes do not decode or parse. The check comes after the hash check, so a corrupted blob fails `hash_mismatch`.

### ReadonlyBlobStore

`store.readonly()` returns a frozen `ReadonlyBlobStore` that can only read: `uri`, `describe`, `get`, `has`, `stat`, `getStream`, `getRangeUnverified?`, `getFile`, `list?`, `listEntries?`, `blob(hash)` and `readonly()` (itself). Its `blob(hash)` gives a `ReadonlyBlobHandle`, a `BlobHandle` without `share` and `remove`. `put`, `putStream`, `putFile`, `remove`, `removeIf`, `share` and `uploadLink` are absent, in the types and at run time, so code handed the view cannot write. Its `describe()` adds `readonly: true` and reports `put`, `remove`, `share` and `upload` as `{ state: "unsupported", learnedBy: "adapter" }`.

`getRangeUnverified`, `list`, `remove`, `share` and `uploadLink` exist only when the adapter offers them. `getRangeUnverified` is on every built-in adapter and returns bytes that are not checked against the hash. Check for the specific method before calling. The operations in `describe()` report permissions for groups of methods.

### BlobStat

`stat(hash)` returns `{ size, modifiedAt? }`. `size` is the blob's length in bytes. `modifiedAt` is Unix milliseconds at the store's precision, the same unit as `WriteIdentity.modifiedAt`; it is absent when the store has no write time to give. An absent blob fails `not_found`.

The built-in stores answer from metadata and read nothing: `file` from the file's size and modification time, `s3` from a HEAD (`ContentLength`, `LastModified`), `az` from the blob's properties, `gs` from the object's metadata, `memory` from the blob it holds and its write time, and `https` from a HEAD (`Content-Length`, and `Last-Modified` when the host sends it). An `https` host that sends no `Content-Length` makes `stat` fail `unsupported`. A custom adapter without `stat` still answers: the store reads the blob through the verified stream and counts its bytes, with no `modifiedAt`, so it costs a full read. `stat` is not an operation in `describe()`; a call to an adapter's `stat` counts as `has` for what the store learns.

### Guarded removal

Check for both `store.listEntries` and `store.removeIf` before use. They share the `list` and `remove` operations in `describe()` and `withStoreFaults`. Either method in a group makes that operation supported. A guarded deletion that succeeds teaches `remove` as `allowed`, a forbidden deletion teaches `denied`, and a kept result leaves the learned permission unchanged. The file, memory, S3, Azure and GCS adapters offer both. HTTPS offers neither.

Each `StoreEntry` is `{ hash, identity, size? }`; `size` is the blob's length in bytes, given by the `file`, `memory`, `s3`, `az` and `gs` stores and optional for custom adapters. Its `WriteIdentity` has a finite `modifiedAt` number in Unix milliseconds and may include opaque `etag` and `generation` strings. Keep the complete identity with its hash. Listing observes individual writes and does not take a snapshot of the store.

Pass exactly one `RemoveCondition` to `await store.removeIf(hash, condition)`:

- `{ notWrittenAfter: cutoff }` accepts a reported modification time at or before the finite Unix millisecond cutoff. A later time returns `{ status: "kept", reason: "newer" }`.
- `{ unchangedSince: entry.identity }` compares the time and all identity fields. A mismatch returns `{ status: "kept", reason: "changed" }`.

The other `RemoveResult` values are `{ status: "removed" }` for success and `{ status: "kept", reason: "missing" }` when the adapter finds no blob. Invalid hashes or malformed conditions raise `invalid_input`.

Only `refresh: true` asks for a refresh; any other value is ignored, as it was before `refresh` existed. It is off by default. With `{ refresh: true }`, a put of a blob the store already holds makes its write time current, so a `removeIf` sweep with an earlier `notWrittenAfter` cutoff keeps it and a guard taken earlier with `unchangedSince` sees it changed. An absent blob is written as usual. Pass it when storing a blob that may be an old orphan about to be swept. A `file` or `memory` store makes the write time current on every put, so `refresh` changes nothing there. On S3, R2, Azure and Google Cloud Storage a put without `refresh` leaves the write time of the first write. `refresh` is off by default because on a versioned bucket (S3, R2) and with Azure blob versioning it adds a version; [adapters](adapters.md) says what each store does. It does not close the gap between `removeIf`'s own check and its delete.

**File** checks the modification time and, for identity comparisons, a generation derived from device, inode and nanosecond modification and change times. Checking and unlinking are separate. A concurrent write in that gap can be deleted.

**S3** uses `ListObjectsV2` for listing and for both guards to preserve fractional modification times. Guarded removal requires list permission as well as delete permission. The adapter requests the key as a prefix and matches the exact key. Directory buckets (`--x-s3`) require a slash-ended prefix, so a guard may scan the entire store.

The adapter sends `DeleteObject` with `If-Match` on the observed ETag. AWS S3 atomically checks the ETag and, for directory buckets, the observed modification time via `IfMatchLastModifiedTime`. A failed precondition (412) returns `kept` with reason `changed`. An unresolved conflict (409) raises `unavailable`. A same-ETag rewrite can escape detection within one timestamp tick (typically one second). On general-purpose buckets a same-ETag rewrite between the check and deletion can also escape detection. On R2 and other compatible endpoints the atomic guarantee depends on support for conditional deletion. The adapter never retries unconditionally. On a versioned bucket deletion adds a delete marker and leaves the earlier version restorable.

## StoreDescription

```ts
import type { AuthKind, OperationReport, StoreOperation, Versioning } from "@clockgrove/grovestore";

interface StoreDescription {
  uri: string; // without username or password
  scheme: string; // "file", "https", "s3", ...
  identity: string; // who the store acts as: "anonymous", an OS user, an access key id or caller ARN
  expiresAt?: Date; // credential expiry when reported
  auth: AuthKind; // "none" | "local" | "bearer" | "basic" | "key" | "accountKey" | "serviceAccount" | "sas" | "profile" | "identity"
  operations: Record<StoreOperation, OperationReport>; // { state, learnedBy, maxExpiresInS?, resumes?, removesParts? } for each operation
  versioning?: Versioning; // "on" | "off" | "unknown", when the adapter reports it
  readonly?: boolean; // true on the view from `store.readonly()`
}
```

`state` is `allowed`, `denied`, `unsupported` or `unknown`. `learnedBy` is `adapter`, `probe` or `credential`. What each means and how the store learns them: [Concepts](concepts.md#describe-what-this-store-lets-you-do).

## StoreError

```ts
import type { StoreErrorKind } from "@clockgrove/grovestore";

declare class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly details: Record<string, unknown>;
  constructor(
    kind: StoreErrorKind,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  );
}
```

Every failure of a store call is a `StoreError`, except an abort: a call whose `signal` aborted rejects with `signal.reason`, never a `StoreError`. By default that is a `DOMException` named `AbortError`; `AbortSignal.timeout(ms)` gives one named `TimeoutError`. Tell them apart with `signal.aborted` or `error === signal.reason`, or with `isStoreError(error)`.

Its `name` is `"StoreError"`. `kind` is one of `invalid_input`, `unknown_scheme`, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unsupported`, `unavailable`, `credential_failed` and `expired` ([when each occurs](concepts.md#errors)). `cause` holds the underlying error when there is one.

`details` fields you can rely on:

| Kind or source                              | `details`                                                                                                                     |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `hash_mismatch` on a read                   | `hash`, `actual`                                                                                                              |
| `hash_mismatch` on a write stream           | `hash`, `actual`, `size`, `actualSize`                                                                                        |
| `unknown_scheme`                            | `scheme`, `schemes` (the schemes available)                                                                                   |
| `credential_failed`                         | `source` (the source's name); for a wrong kind also `kind` and `accepts`                                                      |
| `unavailable` from an idle request          | `timeoutMs` (on `s3`, `az`, `gs` and `https`)                                                                                 |
| `https` adapter                             | `status`, `url`                                                                                                               |
| `unavailable` from a refused redirect       | `status` (the redirect status), `url` (the blob URL), `location` (the refused target, without credentials, query or fragment) |
| `unsupported` from `get` over `maxGetBytes` | `operation` (`"get"`), `hash`, `maxGetBytes`                                                                                  |
| `s3` adapter, from an S3 answer             | `store`, `operation`, `identity`, `status`, `code`; sometimes `mayBeAbsent`                                                   |
| `s3` adapter, about its credential          | `store`, `operation`, `identity`; `accepts` when none was found                                                               |
| `az`, `gs` or `s3` without its SDK          | `packages` (`{ name, version }[]`), `install` (the npm command)                                                               |
| `text()` or `json()` on bad bytes           | `reason`: `"not_utf8"` or `"not_json"`                                                                                        |
| `withStoreFaults`                           | `injected: true`, `operation`                                                                                                 |

## StoreRegistry

A set of adapters and credential sources that opens many stores. `openBlobStore` builds a new one on each call.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StoreRegistry } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const none: CredentialSource = { name: "none", resolve: async () => undefined };

const registry = new StoreRegistry(); // the built-in adapters and the global fetch
registry.registerCredentialSource(none);
console.log(registry.schemes().join(" ")); // az file gs https memory s3

const store = await registry.open(pathToFileURL(await mkdtemp(join(tmpdir(), "blobs-"))).href);
console.log((await store.describe()).scheme); // file
```

| Member                             | Effect                                                                                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `new StoreRegistry(options?)`      | `builtIns` (default `true`; `false` starts with no adapters), `fetch` (default global `fetch`), `idleTimeoutMs` (default `DEFAULT_IDLE_TIMEOUT_MS`) `maxGetBytes` (default no limit) and `observer` (default none) |
| `registerAdapter(adapter)`         | adds an adapter, replacing one of the same scheme; returns the registry                                                                                                                                            |
| `registerCredentialSource(source)` | adds a source, asked after those registered before; returns the registry                                                                                                                                           |
| `schemes()`                        | the registered schemes, sorted                                                                                                                                                                                     |
| `open(uri)`                        | a `BlobStore`, with the same errors as `openBlobStore`                                                                                                                                                             |

## Store call events

With an `observer` option the store calls it, synchronously, twice for each call: a `start` event and an `end` event. What the observer throws or returns is ignored, and without one the store is not wrapped and no event is built. A handle call reports the store method it runs (`text()` is `get`).

| Field        | Phases | Meaning                                                                                                                               |
| ------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `phase`      | both   | `"start"` or `"end"`                                                                                                                  |
| `id`         | both   | pairs a call's `start` with its `end`                                                                                                 |
| `operation`  | both   | the store method (`StoreCallOperation`; `abandonUpload` is one)                                                                       |
| `scheme`     | both   | the store's scheme                                                                                                                    |
| `hash`       | both   | the call's hash, when it has one; on a successful `put` or `putFile` end, the stored hash                                             |
| `bytes`      | `end`  | blob bytes moved; `0` for `has`, `stat`, `describe`, listings, `remove`, `share`, `uploadLink` and a failed call that is not a stream |
| `durationMs` | `end`  | milliseconds from start to end                                                                                                        |
| `outcome`    | `end`  | `"ok"`, `"failed"` or `"cancelled"`                                                                                                   |
| `errorKind`  | `end`  | the `StoreErrorKind` when a `StoreError` failed the call                                                                              |

A streamed read (`getStream`, `getRangeUnverified`) ends when its stream ends, fails or is cancelled; a listing ends when iteration completes, fails or is returned early. An event never holds a URI, credential, signed URL, error message or bytes. Recipes: [trace each call](recipes.md#trace-each-call-with-opentelemetry) and [keep an audit log](recipes.md#keep-an-append-only-audit-log).

## parseHash

`parseHash(text)` reads a sha256 hash in the forms other tools print and returns the 64 lowercase hex characters that every store method takes. Store methods themselves still accept only that lowercase form.

```ts
import { isStoreError, parseHash } from "@clockgrove/grovestore";

const hex = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
console.log(parseHash(`sha256:${hex.toUpperCase()}`)); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
console.log(parseHash("sha256-LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=") === hex); // true

try {
  parseHash("md5:abc");
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // invalid_input
}
```

| Form                 | Example                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------- |
| 64 hex characters    | `2CF2...9824` or `2cf2...9824`; any case                                                                   |
| `sha256:` and hex    | `sha256:2cf2...9824`; the prefix and the hex in any case                                                   |
| `sha256-` and base64 | `sha256-LPJN...LmCQ=`; the Subresource Integrity form, standard base64 of 32 bytes with its `=`, canonical |

Anything else fails `StoreError` of kind `invalid_input` with `details.hash` set to the input: a value that is not a string, another algorithm, the wrong length, base64url or unpadded base64, base64 that is not canonical, or text with spaces around it (nothing is trimmed). The same function is exported by the core entry.

## Bulk calls

```ts
import type {
  BlobStore,
  BulkInputs,
  BulkOptions,
  BulkResult,
  BulkWorkOptions,
  FileTarget,
  HashInput,
  PutFilesOptions,
  ReadonlyBlobStore,
  RemoveManyOptions,
  RemoveResult,
  RemoveTarget,
} from "@clockgrove/grovestore";

declare const DEFAULT_BULK_CONCURRENCY: 8;

declare function putFiles(
  store: Pick<BlobStore, "putFile">,
  paths: BulkInputs<string>,
  options?: PutFilesOptions,
): AsyncGenerator<BulkResult<string, string>>;

declare function getFiles(
  store: Pick<ReadonlyBlobStore, "getFile">,
  targets: BulkInputs<FileTarget>,
  options?: BulkOptions,
): AsyncGenerator<BulkResult<FileTarget, string>>;

declare function hasMany(
  store: Pick<ReadonlyBlobStore, "has">,
  hashes: BulkInputs<HashInput>,
  options?: BulkOptions,
): AsyncGenerator<BulkResult<HashInput, boolean>>;

declare function removeMany(
  store: Pick<BlobStore, "remove" | "removeIf">,
  targets: BulkInputs<RemoveTarget>,
  options?: RemoveManyOptions,
): AsyncGenerator<BulkResult<RemoveTarget, RemoveResult>>;

declare function runMany<I, V>(
  inputs: BulkInputs<I>,
  work: (input: I, options: BulkWorkOptions) => Promise<V>,
  options?: BulkOptions,
): AsyncGenerator<BulkResult<I, V>>;
```

Each call moves, checks or removes many blobs and yields one result per input. `inputs` is any iterable or async iterable object, so an array or a generator passes straight in, and `hasMany` and `removeMany` take `store.list()` and `store.listEntries()` as they are; `putFiles` takes file paths and `getFiles` takes `{ hash, path }`, so map a listing to those first. A string or any other non-iterable `inputs` rejects `invalid_input`. A result is `{ input, ok: true, value }` or `{ input, ok: false, error }`, where `error` is the `StoreError` that call failed with; one failed input does not stop the others.

| Call                         | Input                                            | `value` of an ok result                                           |
| ---------------------------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| `putFiles(store, paths)`     | file paths                                       | the blob's hash; the option `refresh` is passed to each `putFile` |
| `getFiles(store, targets)`   | `{ hash, path }`                                 | the `path` written                                                |
| `hasMany(store, hashes)`     | hashes, or objects with a `hash` such as entries | `true` when the store holds the blob                              |
| `removeMany(store, targets)` | hashes, or `{ hash, condition? }`                | a [`RemoveResult`](#guarded-removal)                              |
| `runMany(inputs, work)`      | anything                                         | what `work(input, { signal })` returns                            |

| Option        | Type          | Default                    | Effect                                                                                                                        |
| ------------- | ------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `concurrency` | `number`      | `DEFAULT_BULK_CONCURRENCY` | How many calls run at once; a positive safe integer, else the call rejects `invalid_input`. `DEFAULT_BULK_CONCURRENCY` is `8` |
| `stopOnError` | `boolean`     | `false`                    | Stops at the first failed input: no new work starts, running calls are aborted and iteration rejects with that `StoreError`   |
| `signal`      | `AbortSignal` | none                       | Aborts the whole call: no new work starts, running calls get the signal and end, and iteration rejects with `signal.reason`   |

Results arrive in completion order, not input order; match them by `input`. Inputs are pulled only as slots free up, so memory stays flat however many inputs there are, even for a listing of millions of hashes. Breaking out of the loop also ends the running calls. A value thrown that is not a `StoreError`, such as a bug in your `work` function, ends the iteration with that value.

`removeMany` takes the option `condition`, the same [`RemoveCondition`](#guarded-removal) as `removeIf`, for every input that has none of its own; a `{ hash, condition }` input overrides it. With a condition it calls `removeIf`; without one it calls `remove`, and a `false` becomes `{ status: "kept", reason: "missing" }`. Its value is always a `RemoveResult`. A store with neither method fails `unsupported`.

`runMany` is the runner the other four share. Pass your own work, and hand its `signal` to each store call so a stop or an abort reaches the call. Recipes: [copy every blob to another store](recipes.md#copy-every-blob-to-another-store) and [sweep blobs no record uses](recipes.md#sweep-blobs-no-record-uses).

## Keeping two stores in step

```ts
declare function syncStores(
  source: BlobStore,
  target: BlobStore,
  options?: SyncOptions,
): Promise<SyncResult>;

interface SyncOptions extends CallOptions {
  mirror?: boolean; // remove target entries and files the source lacks; default false
  allowEmptySource?: boolean; // let mirror run when the source holds no entries and no files; default false
  dryRun?: boolean; // return the plan without changing the target; default false
  concurrency?: number; // default DEFAULT_BULK_CONCURRENCY (8)
}

interface SyncPlan {
  copyFiles: string[]; // hashes
  copyEntries: string[]; // ids
  removeEntries: string[]; // ids
  removeFiles: string[]; // hashes
}

interface SyncResult {
  plan: SyncPlan; // each list is sorted
  dryRun: boolean;
}
```

`syncStores` makes `target` hold what `source` holds. The files are every blob `source.list()` yields plus every hash a named-file entry of the source uses, so a store used only by hash syncs its blobs. A file is skipped when `target.has(hash)` is true: blobs are content addressed, so nothing is guessed from size or ETag. A file is copied as a verified stream.

When the source keeps records, each entry is copied with its id, `storedAt`, name, content type, metadata and expiry. An id the target already holds is not rewritten. A source with entries and a target without records fails `unsupported` with `details.operation` `"files"` before any write; a source with neither records nor `list` fails `unsupported` with `details.operation` `"list"`.

`mirror: true` also removes the target entries whose id the source lacks, as `FileStore.remove` does, and the target blobs the source lacks that no remaining target entry uses. Where the target has `removeIf`, a blob goes with `removeIf(hash, { notWrittenAfter })` set to the start of the call, so a blob written during the call stays; otherwise it goes with `remove`. `mirror` needs the target's `list` and a remove, else it fails `unsupported`. When the source holds no entries and no files, `mirror` fails `invalid_input` with `details.option` `"allowEmptySource"` before any change, unless you pass `allowEmptySource: true`.

`dryRun: true` returns the plan the real run follows and changes nothing; the real run returns the same plan.

The call stores all files before any entry, then writes the entries, then removes entries for `mirror`, then removes files. An interrupted call leaves no entry without its file. Call it again: it plans only what is left and finishes. See [Two stores in step](concepts.md#two-stores-in-step).

## Credential types

```ts
import type { CredentialKind, StoreOperation } from "@clockgrove/grovestore";

interface CredentialSource {
  readonly name: string; // named in credential_failed errors
  resolve(request: CredentialRequest): Promise<CredentialAnswer | undefined>; // undefined: ask the next source
}

interface CredentialRequest {
  scheme: string;
  uri: string; // without credentials
  accepts: CredentialKind[]; // "bearer" | "basic" | "key" | "accountKey" | "serviceAccount" | "sas" | "profile" | "identity", in the adapter's order of preference
  operations: StoreOperation[]; // what the adapter will use the credential for
}

type CredentialAnswer =
  | {
      kind: "bearer";
      token: string;
      identity?: string;
      expiresAt?: Date;
      operations?: StoreOperation[];
    }
  | {
      kind: "basic";
      username: string;
      password: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "profile";
      profile: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "identity";
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "key";
      id: string;
      secret: string;
      sessionToken?: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "accountKey";
      accountKey: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "serviceAccount";
      projectId: string;
      clientEmail: string;
      privateKey: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "sas";
      token: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    };
```

How sources are asked and what each field does: [Concepts](concepts.md#credential-sources).

## Files with names

`openFiles(store)` returns a `FileStore` over a store whose backend keeps records. A store without them fails every call `unsupported` with `details.operation` `"files"`. Concepts, costs, limits and the layout: [Files with names](concepts.md#files-with-names).

| Member                       | Result                                                                                        | Fails                                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `put(source, options?)`      | the new `FileEntry`; `source` is any [put source](#put-sources); options are `FilePutOptions` | `invalid_input` for a bad name, `contentType`, `metadata`, `expiresAt` or `replaces`, and what `put` raises |
| `get(id, options?)`          | the `FileEntry` of an id                                                                      | `invalid_input` for a value that is not an id (a name too), `not_found`                                     |
| `latest(name, options?)`     | the newest `FileEntry` of the name, or `undefined`; the only call that chooses                | `invalid_input`                                                                                             |
| `byName(name, options?)`     | an async iterable of every `FileEntry` of the name, newest first                              | `invalid_input`                                                                                             |
| `find(query, options?)`      | an async iterable of every `FileEntry` whose name matches `{ prefix }` or `{ pattern }`       | `invalid_input`                                                                                             |
| `withHash(hash, options?)`   | an async iterable of a `FileRef` per entry that holds the hash, read from markers only        | `invalid_input`                                                                                             |
| `remove(id, options?)`       | `true` when an entry was removed                                                              | `invalid_input`                                                                                             |
| `removeName(name, options?)` | how many entries were removed                                                                 | `invalid_input`                                                                                             |
| `erase(id, options?)`        | an `EraseResult`: `{ removed, fileDeleted }`                                                  | `invalid_input`                                                                                             |
| `sweep(options?)`            | an async iterable of `SweepFinding`                                                           | `invalid_input`, `unsupported`                                                                              |

`FileEntry` is `{ id; name?; hash; size; contentType?; metadata?; expiresAt?; storedAt }`. `FileRef` is `{ id; name?; hash; expiresAt? }`. `FilePutOptions` is `PutSourceOptions` without `refresh` plus `{ name?, contentType?, metadata?: Record<string, string>, expiresAt?, replaces? }`; `replaces` is the id of an entry removed once the new one is stored. `FileQuery` is `{ prefix: string } | { pattern: string }`; in a pattern `*` and `?` match within one part of a name and a part `**` matches any number of parts.

`EraseOptions` is `{ keepWrittenWithinMs?, signal? }`. `erase` keeps a file written in the last day unless `keepWrittenWithinMs` says otherwise; call `erase(id, { keepWrittenWithinMs: 0 })` to erase at once. It deletes the file only when no other entry uses it and the store's `removeIf` finds it not written within `keepWrittenWithinMs` (default a day, as in `sweep`), measured from the start of the call; a fresh file is kept and `fileDeleted` is `false`, as it is on a store without `removeIf`. Use `0` only when no write of the same file can be in flight.

`SweepOptions` is `{ delete?, keep?, keepWrittenWithinMs?, checkMarkers?, from?, before?, after?, signal? }`. `delete` defaults to `false`, which only reports. `keep` is a set of hashes or a function from a hash to a boolean. `keepWrittenWithinMs` defaults to a day. `checkMarkers` (default `false`) reads the entry of each unexpired marker older than `keepWrittenWithinMs` and reports those with none. `from` is the lowest hash visited and `before` the first not visited (hex prefixes are fine); `after` is a full hash to resume after. A `SweepFinding` is `{ kind: "expired"; hash; entry: FileRef; deleted }`, `{ kind: "orphan"; hash; entry: FileRef; deleted }` (a marker with no entry, found with `checkMarkers`) or `{ kind: "unused"; hash; size?; writtenAt; deleted }`. A `delete` sweep needs a store with `removeIf`, and a sweep needs `listEntries`; without them it fails `unsupported`. A file stored with plain `put` has no entry: pass its hash in `keep`.

Adapters keep records through an optional `records` member of the backend, with `get`, `put`, `remove` and a resumable `list` of keys under a prefix, and an optional `maxKeyLength`: the longest key, in UTF-8 bytes, the backend keeps under its own prefix, which `put` checks a name against before it stores the file (`s3`, `az` and `gs` set it to 1024 less their `<prefix>/metadata/`; `file` sets it to the platform's longest path, 4095 on Linux, 1023 on macOS and 32758 on Windows, less the length of `<folder>/metadata/` and 6 for the hash fan-out), and an optional `tempPartLength`: the length of a temporary sibling `put` writes first, which `openFiles` also makes room for when a name's last part is shorter (`file` sets it to 41). The built-in `memory`, `file`, `s3`, `az` and `gs` adapters have it. `https` and an adapter without it fail `unsupported`. An `s3` directory bucket (a name ending `--x-s3`) keeps no records, because it lists out of order and takes no `StartAfter`; `openFiles` fails `unsupported` there.

## serveStore

`serveStore(target: BlobStore | FileStore, options: ServeOptions): (request: Request) => Promise<Response>` turns a store (keys are hashes) or a `FileStore` from `openFiles` (keys are names) into a handler for download, list, upload and remove. It throws `invalid_input` for a missing `authorize`, a `target` that is neither, a bad `uploadExpiresInS` or an `uploadSecret` under 32 bytes. Recipes for Next.js, Hono, Express and Cloudflare Workers: [Serve files over HTTP](recipes.md#serve-files-over-http). The ideas: [Serve a store over HTTP](concepts.md#serve-a-store-over-http).

| Option             | Meaning                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize`        | Required `Authorize` function, called for every operation                                                                             |
| `basePath`         | The path the routes sit under; default `"/"`. A request outside it fails 404 `not_found`                                              |
| `origins`          | Other origins (such as `https://app.example`) allowed to make changes and to read answers; the request's own origin is always allowed |
| `disposition`      | `"attachment"` (default) or `"inline"` for downloads                                                                                  |
| `uploadSecret`     | A string or `Uint8Array` of at least 32 bytes that signs completion tokens; direct uploads need it                                    |
| `uploadExpiresInS` | How long an upload link lasts, in seconds; a positive integer, default 900                                                            |
| `onError`          | Called with the original error of every store failure and every 5xx answer; an error it throws is ignored                             |

### Routes

A path under `basePath` is a name (files) or a hash (blobs), split on `/` and percent-decoded; a bad encoding fails 400 `bad_encoding`.

| Request                      | Does                                                                                                                                                             | Success                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `GET <name>`, `HEAD <name>`  | Download; files read the newest entry of the name                                                                                                                | 200, 206 for a range, 304                               |
| `GET <base>/?prefix=&limit=` | List files (`{ entries, truncated }`, entries are `FileEntry`) or hashes (`{ hash }`); `limit` is 1 to 1000, default 1000                                        | 200                                                     |
| `PUT <name>`                 | Upload the body. A blob store needs `Content-Length` (else 411 `length_required`) and checks the hash in the path; files take `Content-Type` as the entry's type | 201 with the `FileEntry`, or `{ hash, size }` for blobs |
| `DELETE <name>`              | Remove: `{ removed }`, the count of entries removed (files) or a boolean (blobs)                                                                                 | 200                                                     |
| `POST <name>?upload`         | Start a direct upload ([below](#direct-uploads))                                                                                                                 | 200                                                     |
| `POST <name>?complete`       | Finish a direct upload                                                                                                                                           | 201 (files) or 200 (blobs)                              |
| `OPTIONS`                    | Answers 204 for a listed origin; otherwise 405                                                                                                                   | 204                                                     |

Any other method or `POST` form fails 405 `method_not_allowed` with an `allow` header.

### authorize and grants

`authorize(call)` returns, or resolves to, `false`, `null` or `undefined` to refuse (403 `forbidden`, reason `not_allowed`), `true` to allow, or a `ServeGrant` to allow with limits. Throwing a `StoreError` of kind `unauthenticated` answers 401 `unauthenticated`, and of kind `forbidden` answers 403 as a refusal; any other error answers 500 `internal`.

`ServeCall` is `{ operation, name, request, size?, contentType? }`. `operation` is `"get"` (also for `HEAD`), `"list"`, `"put"` (an upload, a direct upload start and its completion) or `"remove"`. `name` is the name or hash, or for `list` the asked prefix (`""` for none). `size` is the declared size of an upload and `contentType` its declared type. `ServeGrant` is `{ prefix?, maxSize?, contentTypes? }`:

- `prefix`: every name must start with it, else 403 `outside_prefix`. A list is cut to the prefix; a list that asks for a prefix outside it fails 403 `outside_prefix`.
- `maxSize`: a declared size above it fails 413 `invalid_input`, reason `too_large`. A body without a declared length is counted as it arrives and fails the same way once it passes the limit.
- `contentTypes`: media types (`type/subtype` or `type/*`, case-insensitive, parameters ignored). An upload with another type, or none, fails 415 `invalid_input`, reason `type_not_allowed`.

### Origins

A `PUT`, `POST` or `DELETE` whose `Origin` header is neither the request's own origin nor in `origins` fails 403 `forbidden`, reason `cross_origin`. Without `Origin`, a `Sec-Fetch-Site` of `cross-site` or `same-site` is refused the same way. A response to a listed origin carries `access-control-allow-origin` for it, `vary: Origin` and `access-control-expose-headers`; an `OPTIONS` call from it also gets the allowed methods and headers.

### Download headers

A download carries `content-type` (the entry's type, else `application/octet-stream`), `content-disposition` (`attachment` with the file's last name part as `filename`, or what `disposition` says), `x-content-type-options: nosniff` and `content-security-policy: sandbox`. Files answer `cache-control: private, no-cache`; blobs answer `private, max-age=31536000, immutable`, since a hash never changes.

### Range, ETag and If-None-Match

The `ETag` is the hash in quotes. `If-None-Match` with that tag, a weak form of it or `*` answers 304 with no body. `Accept-Ranges: bytes` is set, and a `Range` of one range (`bytes=a-b`, `bytes=a-` or `bytes=-n`) answers 206 with `Content-Range` when the store has `getRangeUnverified`; a range past the end fails 416 `invalid_input`, reason `range_not_satisfiable`, with `content-range: bytes */<size>`. `If-Range` with another value, a multiple range or a malformed one answers the whole blob. A range read is not checked against the hash; only a whole read is. `HEAD` answers the headers and `content-length` with no body.

### Errors

An error answer is JSON, `{ "error": { "kind", "reason"? } }`, with `cache-control: private, no-store`. The `kind` is a `StoreErrorKind` or `internal`; `reason` is a short lowercase code. The answer never holds a message, a credential, a bucket name or a local path; `onError` receives the original error for your log.

| Status | kind                                                           | When                                                                                                                           |
| ------ | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 400    | `invalid_input`                                                | A bad request; reasons `bad_encoding`, `bad_length`, `bad_body`, `bad_size`, `bad_content_type`, `bad_limit`, or a store's own |
| 401    | `unauthenticated`                                              | `authorize` threw `unauthenticated`                                                                                            |
| 403    | `forbidden`                                                    | Reasons `not_allowed`, `outside_prefix`, `cross_origin`, `bad_token`                                                           |
| 404    | `not_found`                                                    | A missing name or hash, or a path outside `basePath`                                                                           |
| 405    | `invalid_input`                                                | Reason `method_not_allowed`                                                                                                    |
| 411    | `invalid_input`                                                | Reason `length_required`                                                                                                       |
| 413    | `invalid_input`                                                | Reason `too_large`                                                                                                             |
| 415    | `invalid_input`                                                | Reason `type_not_allowed`                                                                                                      |
| 416    | `invalid_input`                                                | Reason `range_not_satisfiable`                                                                                                 |
| 422    | `hash_mismatch`                                                | The bytes do not match the hash                                                                                                |
| 500    | `internal`, `unknown_scheme`                                   | An error that is not a store error, or an unknown scheme                                                                       |
| 501    | `unsupported`                                                  | The store cannot do it; reasons `no_upload_link`, `already_stored`                                                             |
| 502    | `unauthenticated`, `forbidden`, `credential_failed`, `expired` | The handler's own credential to the store failed                                                                               |
| 503    | `unavailable`                                                  | The store could not be reached                                                                                                 |

### Direct uploads

On a store with `uploadLink` and with `uploadSecret` set, `POST <name>?upload` takes JSON `{ hash?, size, contentType? }` (`hash` is required for files and is the path for blobs). It asks `authorize` for a `put` with that size and type, then answers `{ link: { url, method, headers, expiresAt }, token }`. The caller sends the bytes to `link.url` with `link.headers`, then `POST <name>?complete` with `{ token }`. The token is signed, names the path, hash, size and type, and is good until the link and an hour more have passed; another path or a bad signature fails 403 `bad_token`. Completion asks `authorize` again, checks the stored size and reads the blob to check its hash; a mismatch fails 422 `hash_mismatch` and records nothing. The blob is removed only when its bytes fail their own hash and no file entry points at it; a valid blob of another size, or a corrupt one an entry already references, is kept, and only a match records the file entry. Without `uploadSecret`, without `uploadLink` on the store, or for a blob the store already holds, `?upload` fails 501 `unsupported`; send the file with `PUT`.

On a runtime without local files (the core on Workers), a file upload is held in memory up to `maxSize` before it is stored.

## Adapter types

`StoreAdapter`, `AdapterContext`, `StoreBackend`, `StreamSource`, `PutStreamOptions`, `PartUpload`, `StoredPart` and `OutgoingPart` are the types for writing an adapter. Their shapes and the guarantees the store adds around a backend: [Adapters](adapters.md#write-your-own-adapter).

`OperationReport` is `{ state: OperationState; learnedBy: LearnedBy; maxExpiresInS?: number; resumes?: boolean; removesParts?: boolean }`; `maxExpiresInS` is the longest link `share` makes, when the backend sets `shareMaxExpiresInS`, and on `upload` the longest link `uploadLink` makes, when it sets `uploadMaxExpiresInS`; `resumes` is on `list` and `put`: on `list`, `true` when the backend sets `resumesList`, so `list` and `listEntries` honour `after` and yield ascending hashes; on `put`, `true` when the backend sets `parts`, so `putFile` resumes uploads from a token. `removesParts` is on `put` with `resumes`: the `removesParts` of `parts`, whether `abandonUpload` can remove stored parts. The store also drops anything a backend yields that is not after `after`. `withStoreFaults` keeps `resumesList`. `StoreBackend.parts` is a `PartUpload`: `{ minPartBytes, maxPartBytes, maxParts, removesParts, begin, listParts, sendPart, complete, abandon }`. `begin(hash, size)` resolves an upload id that carries no credential; `listParts(hash, id)` gives the `StoredPart`s `{ number, size, sha256?, md5? }` (numbers from 1, checksums lowercase hex) and throws `not_found` when it knows the upload is gone, or returns none where it cannot tell, so every part is sent again; `sendPart(hash, id, part)` stores an `OutgoingPart` `{ number, bytes, sha256, md5 }` that the store has already checked against the file; `complete(hash, id, parts)` joins parts 1 to n into the blob, which shows only then, and may resolve `"held"`; `abandon(hash, id)` removes the parts and resolves `false` where it cannot. With `parts` set the store offers `putFile` resumes and `abandonUpload`, and `describe()` reports `put` with `resumes: true` and `removesParts`. The store reads the file itself, hashing each part's sha256 and md5, so a runtime with no file system fails `unsupported`. `ShareOptions` is `{ expiresInS: number; contentType?: string; fileName?: string; disposition?: ShareDisposition }`: `expiresInS` is a positive integer, `contentType` a media type such as `image/png`, `fileName` a non-empty string, and `ShareDisposition` is `"inline" | "attachment"`. The link answers with that `Content-Type` and with `Content-Disposition: <type>; filename="<ASCII fallback>"; filename*=UTF-8''<percent-encoded>` (`fileName` alone means `attachment`; the fallback replaces every character outside printable ASCII, and `"`, `\` and `%`, with `_`). An untrusted upload should be shared as `attachment`, because a browser renders an inline file from the bucket's origin. The store refuses any other key, and a malformed option, with `invalid_input` and `details.option`; a backend without `shareResponseHeaders` fails `unsupported` for any of the three. `BackendShareOptions` is what such a backend's `share` receives: `ShareOptions` plus `contentDisposition`, the header value the store built. `SharedLink` is `{ url: string; expiresAt: Date; expiresInS: number; limitedBy?: "credential" }`. The store refuses an `expiresInS` that is not a positive integer or exceeds `shareMaxExpiresInS` with `invalid_input`, before the backend is called. `UploadLinkOptions` is `{ size: number; expiresInS: number }`, a non-negative and a positive safe integer. `UploadLink` is `{ url: string; method: "PUT"; headers: Record<string, string>; expiresAt: Date; expiresInS: number; limitedBy?: "credential" }`: send exactly `headers` with the body, whose `Content-Length` must equal `size`. `uploadLink` fails `invalid_input` for a bad hash, a `size` that is not a non-negative safe integer, or an `expiresInS` that is not positive or exceeds `uploadMaxExpiresInS`. [Upload links](concepts.md#upload-links) says what each service enforces.

## Built-in adapters

| Export                                  | Scheme   | Details                                                                 |
| --------------------------------------- | -------- | ----------------------------------------------------------------------- |
| `fileAdapter`                           | `file`   | [file](adapters.md#file-a-local-folder)                                 |
| `httpsAdapter`                          | `https`  | [https](adapters.md#https-a-web-host-read-only)                         |
| `memoryAdapter`                         | `memory` | An in-process store: each open is a new, empty store                    |
| `azAdapter`                             | `az`     | [Azure Blob](adapters.md#azure-blob-and-google-cloud-storage)           |
| `gsAdapter`                             | `gs`     | [Google Cloud Storage](adapters.md#azure-blob-and-google-cloud-storage) |
| `s3Adapter`, `createS3Adapter(options)` | `s3`     | [s3](adapters.md#s3-aws-s3-and-cloudflare-r2)                           |
| `createR2Adapter(bucket)`               | `r2`     | [r2](adapters.md#r2-an-r2-binding-in-a-worker)                          |

`createS3Adapter({ requestHandler })` takes an AWS SDK request handler and returns an `s3` adapter that sends through it. All but `createR2Adapter` are registered by default (`r2` needs a binding, so pass `createR2Adapter(env.BUCKET)` in `adapters`); you need the others only to build a `StoreRegistry` with `builtIns: false`, to wrap one with `withStoreFaults`, or to run `runStoreSuite` against one.

## Runtimes without a file system

`@clockgrove/grovestore/core` is the entry for runtimes with no disk. Under the `workerd` condition, `@clockgrove/grovestore` resolves to it too, so Wrangler needs no alias. Node keeps the full entry. The core needs the Workers `nodejs_compat` flag, because it uses `node:crypto` for SHA-256. It never loads `node:fs` or `node:fs/promises`.

It exports `openBlobStore`, `StoreRegistry`, `StoreError`, `isStoreError`, `parseHash`, `openFiles`, `STORE_ERROR_KINDS`, `STORE_OPERATIONS`, `DEFAULT_IDLE_TIMEOUT_MS`, `DEFAULT_BULK_CONCURRENCY`, `runMany`, `putFiles`, `getFiles`, `hasMany`, `removeMany`, `syncStores`, `httpsAdapter`, `memoryAdapter`, `s3Adapter`, `createS3Adapter`, `createR2Adapter` and every type the main entry exports except `FaultCall`, `StoreSuiteCheck`, `StoreSuiteOptions` and `StoreSuiteReport`. It leaves out `fileAdapter`, `azAdapter`, `gsAdapter`, `runStoreSuite`, `withStoreFaults` and `SDK_PACKAGES`. The Azure and Google adapters stay out: they use Node's HTTP agents and sockets, and the Google one finds its fetch on disk.

`openBlobStore` and `new StoreRegistry()` register `https`, `memory` and `s3`. An `s3` store loads the AWS SDK when it opens, so bundle the SDK packages with the Worker. Register others with `adapters: [...]` or `registerAdapter`; an `r2` store needs `createR2Adapter(env.BUCKET)` there ([r2](adapters.md#r2-an-r2-binding-in-a-worker)). `putFile` and `getFile` throw `StoreError` of kind `unsupported` with `details.operation` `"putFile"` or `"getFile"`, before any read, write or backend call; so `putFiles` and `getFiles` yield that error as each input's result. `put` of a stream fails `unsupported` too (see [Put sources](#put-sources)). `put` of any other source, `putStream`, `blob`, `readonly`, `get`, `getStream`, `has`, `stat`, `getRangeUnverified`, `list`, `remove`, `share` and `describe` behave as on Node.

## runStoreSuite

```ts
import type { StoreSuiteOptions, StoreSuiteReport } from "@clockgrove/grovestore";

declare function runStoreSuite(options: StoreSuiteOptions): Promise<StoreSuiteReport>;
```

| Option              | Type                                                 | Effect                                                                                       |
| ------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `adapter`           | `StoreAdapter`                                       | the adapter under test, registered alone                                                     |
| `uri`               | `string`                                             | a store the suite may write to when the adapter takes writes                                 |
| `place`             | `(hash: string, bytes: Uint8Array) => Promise<void>` | writes raw bytes under a hash past the store: seeds a read-only store and plants wrong bytes |
| `credentialSources` | `CredentialSource[]`                                 | sources for an adapter that needs a credential                                               |
| `fetch`             | `typeof fetch`                                       | the HTTP client the adapter gets                                                             |

The report is `{ passed, checks, skipped }`: `passed` is `true` when no check failed, `checks` holds each check's `{ name, status, error? }` with `status` `passed`, `failed` or `skipped` (a skipped check's `error` gives the reason), and `skipped` lists the skipped checks' names in run order. The suite also checks that `stat` gives each stored blob's size, that `stat` of an absent blob fails `not_found`, and that `listEntries` sizes, where given, are right. It also checks cancellation: an aborted signal rejects with its reason, an aborted `putStream` leaves nothing, an aborted `getStream` or list ends, and an aborted `getFile` leaves the target untouched. The checks and an example: [Prove an adapter](adapters.md#prove-an-adapter).

## withStoreFaults

```ts
import type { FaultCall, StoreAdapter, StoreErrorKind } from "@clockgrove/grovestore";

declare function withStoreFaults(
  adapter: StoreAdapter,
  inject: (call: FaultCall) => StoreErrorKind | undefined,
): StoreAdapter;
```

Before each call, the wrapper calls `inject({ operation, hash? })`. `operation` is `open`, `describe`, `put`, `get`, `has`, `list`, `remove`, `share` or `upload`; `put` covers the backend's `put` and `putStream`, and `get` covers `get`, `getStream` and `getRange`. When `inject` returns a kind, the call throws a `StoreError` of that kind with `details.injected: true`. For `hash_mismatch` on `get`, it returns altered bytes instead, so the store's own check raises the error. Example: [Test your error handling](recipes.md#test-your-error-handling).

## Agent tools

Three entry points give an agent SDK ready-made tools over an open store. Each SDK is an optional peer dependency, so the default install carries none of them. Install the one you use:

- `ai-sdk`: `npm install ai@^7.1.16 zod@^4.6.7`
- `openai-agents`: `npm install @openai/agents@^0.24.0 zod@^4.6.7`
- `claude-agent-sdk`: `npm install @anthropic-ai/claude-agent-sdk@^0.3.353 zod@^4.6.7`

| Entry                                     | Call                                | Returns                                        | Spread into                               |
| ----------------------------------------- | ----------------------------------- | ---------------------------------------------- | ----------------------------------------- |
| `@clockgrove/grovestore/ai-sdk`           | `aiSdkTools(store, options)`        | `{ tools, toolApproval }`                      | `generateText` or `streamText`            |
| `@clockgrove/grovestore/openai-agents`    | `openAIAgentsTools(store, options)` | `{ tools }`                                    | `new Agent({ ... })`                      |
| `@clockgrove/grovestore/claude-agent-sdk` | `claudeAgentTools(store, options)`  | `{ mcpServers: { grovestore }, allowedTools }` | `options` of `query({ prompt, options })` |

`options` is `StoreToolsOptions`, a type each entry exports:

| Field                | Default | Meaning                                                                                 |
| -------------------- | ------- | --------------------------------------------------------------------------------------- |
| `put`                | `false` | `true` turns on `put_text` and `put_bytes`; `"approval"` turns them on behind approval. |
| `share`              | `false` | The same for `share_blob`.                                                              |
| `remove`             | `false` | The same for `remove_blob`.                                                             |
| `maxOutputBytes`     | `8192`  | The most bytes of blob content one result carries.                                      |
| `maxShareExpiresInS` | `3600`  | The longest link `share_blob` signs, in seconds.                                        |

| Tool          | What it does                                      | Present when                        | On by    |
| ------------- | ------------------------------------------------- | ----------------------------------- | -------- |
| `read_blob`   | Reads a blob by hash.                             | Always.                             | Default  |
| `read_range`  | Reads a byte range, not checked against the hash. | The store has `getRangeUnverified`. | Default  |
| `check_blob`  | Says whether a blob exists, and its size.         | Always.                             | Default  |
| `list_blobs`  | Lists hashes.                                     | The store has `list`.               | Default  |
| `put_text`    | Stores text.                                      | The store is writable.              | `put`    |
| `put_bytes`   | Stores bytes.                                     | The store is writable.              | `put`    |
| `share_blob`  | Signs a time-limited link.                        | The store has `share`.              | `share`  |
| `remove_blob` | Deletes a blob.                                   | The store has `remove`.             | `remove` |

Output is bounded to `maxOutputBytes`. Large text comes back as its first part with `truncated` and a `more` field that names `read_range` and the offset. A range that starts inside a multi-byte character skips to the next whole one, and says so with `skippedBytes`. Binary is described, not dumped: its sniffed type, size and hash.

A failure reaches the model as `{ error: { kind, message } }`. `kind` is a `StoreError` kind and `message` is the tool's own: a fixed message for that kind, or, for `invalid_input`, a note on what in the tool input is not valid. The store's own message is never passed on, so no credential, signed URL or local path reaches the model.

A tool set to `"approval"` waits for a person, in the way each SDK does it:

- `ai-sdk`: the result holds a `tool-approval-request` part with an `approvalId`. Call again with the messages `[...prior, ...result.response.messages, { role: "tool", content: [{ type: "tool-approval-response", approvalId, approved }] }]`.
- `openai-agents`: the run ends with `result.interruptions`. Call `result.state.approve(item)` or `result.state.reject(item)` for each, then `run(agent, result.state)`.
- `claude-agent-sdk`: the tools are named `mcp__grovestore__<name>`. A tool set to `"approval"` is left out of `allowedTools`, so Claude Code asks your `canUseTool` before each call. A permission mode that skips asking, such as `bypassPermissions`, skips it too.

Stored content is untrusted input to a model. A blob can hold text that reads like instructions, and the tool descriptions tell the model so. Even so, keep `put`, `share` and `remove` behind `"approval"` wherever a blob's text could steer the agent. A worked program is in [Give an agent a store](recipes.md#give-an-agent-a-store).

## Versioning

GroveStore follows semantic versioning. A major release may change or remove public API. Minor and patch releases preserve compatibility.

The package's `exports` point to compiled JavaScript and type declarations in `dist/`, so it needs no TypeScript tooling to use.
