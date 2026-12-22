---
name: grovestore-adapter
description: Write, register, test and debug a custom storage adapter for @clockgrove/grovestore, so openBlobStore can serve a backend that is not built in, such as SFTP, a database, an internal HTTP service, Redis or memory. Use this whenever someone implements StoreAdapter or StoreBackend, adds a new URI scheme to GroveStore, wraps or replaces a built-in adapter, or runs runStoreSuite and needs a conformance check to pass.
license: MIT
---

# Write a GroveStore adapter

An adapter is a `scheme` and an `open(uri, context)` that returns a backend: a few methods that move bytes. The store wraps the backend with hash checks, typed errors, streaming and `describe()`. So keep the backend thin and let `runStoreSuite` prove it.

GroveStore needs Node 24 or later and ESM. First check that a built-in does not already do the job. `s3` takes an `endpoint` for R2, and `https` reads any host with the `<base>/sha256/<hash>` layout.

## 1. Write the backend

`describe`, `get` and `has` are required. Add a method only when the backend can really do it, because its presence is how callers learn that the store offers it.

```ts
import { openBlobStore, runStoreSuite, StoreError } from "@clockgrove/grovestore";
import type { StoreAdapter } from "@clockgrove/grovestore";

const stores = new Map<string, Map<string, Uint8Array>>();

const mapAdapter: StoreAdapter = {
  scheme: "map",
  open(uri) {
    if (!uri.host) throw new StoreError("invalid_input", "Expected map://<name>");
    const blobs = stores.get(uri.host) ?? new Map<string, Uint8Array>();
    stores.set(uri.host, blobs);
    return {
      describe: async () => ({ identity: "process", auth: "local" }),
      async get(hash) {
        const bytes = blobs.get(hash);
        if (!bytes) throw new StoreError("not_found", "The store has no blob with that hash");
        return bytes.slice();
      },
      has: async (hash) => blobs.has(hash),
      async put(hash, bytes) {
        blobs.set(hash, bytes.slice());
      },
      async *list() {
        yield* [...blobs.keys()];
      },
      remove: async (hash) => blobs.delete(hash),
    };
  },
};

const store = await openBlobStore("map://scratch", { adapters: [mapAdapter] });
console.log(await store.has(await store.put(new Uint8Array([1])))); // true

const report = await runStoreSuite({
  adapter: mapAdapter,
  uri: "map://suite",
  place: async (hash, bytes) => {
    stores.get("suite")?.set(hash, bytes);
  },
});
const failed = report.checks.filter((check) => check.status === "failed");
console.log(failed.length, report.passed); // 0 true
```

| Method                                       | Contract                                                                                                                                                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe()`                                 | `identity` and `auth`. Never include a secret. Report `operations` only when you know them.                                                                                                                                        |
| `get(hash)`                                  | The bytes. Throw `not_found` when absent.                                                                                                                                                                                          |
| `has(hash)`                                  | `false` only when the blob is absent. Throw on a refusal or an outage, or callers take it for missing.                                                                                                                             |
| `put(hash, bytes)`                           | Store under `hash`. The same bytes again must succeed and change nothing.                                                                                                                                                          |
| `putStream(hash, source, { size })`          | Call `source()` for the body. See below.                                                                                                                                                                                           |
| `getStream(hash)`                            | A web stream. Throw `not_found` before returning it.                                                                                                                                                                               |
| `getRange?(hash, { offset, length? })`       | Return `{ stream, start }`; `start` is where the stream begins (at most `offset`, `0` for a whole blob). Empty stream at or past the end. `not_found` when absent. The store trims it and does not verify it.                      |
| `list(options?)`                             | Hashes only. Page through all of them and skip other files. To let callers resume, honour `options.after` (yield only hashes greater than it, ascending) and set `resumesList: true`; the store then reports `operations.list.resumes` and rejects an invalid `after`. Without it `after` fails `unsupported`. |
| `stat(hash)`                                 | Optional. `{ size, modifiedAt? }` from metadata, without reading the blob; `not_found` when absent. Without it the store reads the whole blob to count its bytes and gives no `modifiedAt`. `size` must be a non-negative integer. |
| `listEntries(options?)`, `removeIf(hash, condition)` | Hashes with write times, and a delete guarded by one. Add both or neither. `listEntries` honours `after` like `list`. |
| `parts?`                                     | Optional. Makes `putFile` resumable and adds `abandonUpload`: `{ minPartBytes, maxPartBytes, maxParts, removesParts, begin, listParts, sendPart, complete, abandon }`. `begin(hash, size)` returns an upload id with no credential in it (it goes in the caller's token). `listParts` returns `{ number, size, sha256?, md5? }` (from 1, lowercase hex; give only a checksum you can verify) and throws `not_found` when it knows the upload is gone, else returns none (every part is sent again). `sendPart` stores `{ number, bytes, sha256, md5 }`, replacing that number. `complete` joins parts 1 to n so the blob shows only then, resolving `"held"` if it was there. `abandon` removes the parts, `false` where it cannot (`removesParts: false`). |
| `remove(hash)`                               | `true` when removed, `false` when there was none.                                                                                                                                                                                  |
| `share(hash, { expiresInS })`                | A time-limited link; `not_found` when absent. Set `shareMaxExpiresInS` to the longest life. Set `shareResponseHeaders: true` to also get `contentType` and `contentDisposition`; without it a share asking for them fails `unsupported`.                                                                                                                                        |
| `uploadLink(hash, { size, expiresInS })`                | Optional. A signed `PUT` link `{ url, method: "PUT", headers, expiresAt, expiresInS, limitedBy? }` for exactly `size` bytes; offer it only if the service can refuse another size, an overwrite and other bytes. Set `uploadMaxExpiresInS`. |

`removeIf` takes one of two conditions. `{ notWrittenAfter }` keeps a blob with a later `modifiedAt` and returns `{ status: "kept", reason: "newer" }`. `{ unchangedSince }` keeps it as `"changed"` unless `modifiedAt`, `etag` and `generation` all equal the blob's current identity. An absent blob is `"missing"`. Make the check and the delete one atomic step where the backend can. Give each write a `generation` or `etag` if two writes can share a timestamp. The package does not export its own comparison, so write it in the adapter. A caller's `put` or `putStream` may pass `refresh: true` in `options`: a backend with `removeIf` should then make a held blob's write time current, or document that its puts always do.

Every method also gets a trailing `options` with the caller's `signal` (`putStream` gets `{ size, signal }`, `share` gets `{ expiresInS, signal }`, plus `contentType` and `contentDisposition` with `shareResponseHeaders`, and `uploadLink` gets `{ size, expiresInS, signal }`). Ignoring it is safe: the store rejects an aborted call with the signal's reason itself and errors the stream `source()` hands you, so a conforming backend never commits an aborted write, and adapters written for 1.1 work unchanged. Read `options.signal` to stop work early, such as passing it to a client.

The store validates hashes, computes them on `put`, verifies every read and strips credentials from URIs. Do not repeat that work.

Details that are easy to miss:

- **URIs.** A custom scheme is parsed as a generic URL: `uri.pathname` stays percent-encoded, and `?` or `#` ends the path. For a file path use `fileURLToPath("file://" + uri.pathname)`. Refuse a query, fragment or login the adapter does not use, with `invalid_input`.
- **A store that does not exist yet.** Read it as empty and create nothing. Create it on the first write, as `file` does.
- **Connections.** Stores have no `close()`. Open a connection per call, or share a pool that does not keep the process alive.
- **Listing.** Callers delete blobs while they iterate. Read a page, release the cursor or lock, then yield.
- **`describe()`.** An operation you leave out is reported as `unknown` until a call shows more, which is fine.

## 2. Stream when blobs can be large

Without `putStream` and `getStream` the store holds each whole blob in memory. When you add them:

- **Publish only after a clean end.** The body from `source()` errors with `hash_mismatch` at its end when the bytes are wrong. Write to a temporary key and move it into place, or use an upload that commits at the end and abort it on error. Bytes that appear under the key early are visible corruption.
- **Call `source()` again to restart a write.** For a caller's own stream the second call throws, because it cannot be replayed. Let that error through.
- **Stop on abort.** Remove the temporary key or abort the upload when `options.signal` aborts or the source stream errors, so nothing stays under the key.
- **Pass errors along.** Use `pipeline` from `node:stream/promises` so a failure on one side closes the other.

## 3. Map errors to kinds

Callers branch on `kind`, so the mapping is part of the interface. Throw `StoreError(kind, message, { details, cause })`. Anything else becomes `unavailable`, which tells callers to retry.

| Backend says                    | Kind              |
| ------------------------------- | ----------------- |
| no such object                  | `not_found`       |
| no login, or a bad one          | `unauthenticated` |
| a lapsed token                  | `expired`         |
| logged in but refused           | `forbidden`       |
| a bad URI                       | `invalid_input`   |
| a blob over the size limit      | `invalid_input`   |
| timeout, 5xx, connection failed | `unavailable`     |

Keep secrets and signed URLs out of `message` and `details`.

## 4. Ask for credentials and use the given fetch

- Need a secret? Call `await context.credential({ accepts: ["bearer"], operations: ["get", "has", "put"] })` in `open`. It returns the first answer from the caller's sources. Throw `unauthenticated` when it is `undefined`. Do not read environment variables or take secrets from the URI: the caller decides where secrets live.
- Speak HTTP? Use `context.fetch`, not the global, so tests and proxies can replace it. It fails a request that moves no bytes for `context.idleTimeoutMs` (default 30 s) with `unavailable`; a client of your own should honour that value. `context.maxGetBytes` (unset means no limit) is the largest blob `get` may read into memory and the store applies it to `get`; an adapter with its own `getStream` lets the store stop reading early.
- Throw a timeout as `unavailable` with `details.timeoutMs`. Let an abort through as the signal's reason: it is not a `StoreError`.
- Need a vendor SDK? Import it inside `open`, so apps that never use the scheme never load it.

## 5. Prove it

`runStoreSuite` also checks `stat` sizes, `not_found` for an absent blob, and any `size` that `listEntries` gives.

Run `runStoreSuite` in the project's own tests, as above, against an empty store it may write to. It needs no test framework. Assert `report.passed`, and print the failed checks' `name` and `error` when it is false.

Read `report.skipped` as well, since a skipped check proves nothing. The suite stores about 1,000 small blobs and one of 12 MiB, and removes them at the end if the store can remove. Pass `place`, which writes raw bytes under a hash past the store; without it the suite cannot plant wrong bytes to see them caught, and cannot seed a read-only store. With `removeIf`, `place` must overwrite an existing blob and change its write time, `etag` or `generation` even when the bytes are the same: the suite expects `removeIf` to answer `changed` after it. Pass `credentialSources` or `fetch` when the adapter needs them. The suite also checks cancellation: an aborted signal rejects with its reason, an aborted `putStream` leaves nothing under the key, an aborted `getStream` or list ends with the reason, and an aborted `getFile` leaves the target untouched.

If a check fails, fix the adapter:

| Failing check               | Usual cause                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `absent`                    | `get` returned empty bytes or threw a plain error for a missing blob                                    |
| `round trip`                | empty blobs mishandled, or a second `put` of the same bytes fails                                       |
| `stream mismatch`           | bytes were visible under the key before the stream ended                                                |
| `remove`                    | `remove` is not `false` the second time, or `place` left the blob's identity as it was                  |
| `wrong bytes`, `get stream` | `get` and `getStream` read a cached copy instead of what `place` wrote                                  |
| `range`                     | `getRange` slices, past-end, empty and absent cases, or placed wrong bytes are not returned as they are |
| `list`                      | names other than hashes                                                                                 |
| `long list`                 | only the first page of names is read                                                                    |
| `resume list`               | with `resumesList` set: a list that is not ascending, or an `after` that is ignored or not exclusive (skipped without it) |
| `upload in progress`        | bytes are written straight to the key, or large blobs are cut off or dropped                            |
| `broken upload`             | a failed write is not undone, or the source's `StoreError` is replaced                                  |
| `describe`                  | a method exists that `operations` reports as `unsupported`, or the reverse                              |

## Register it

An adapter meant for Cloudflare Workers or another runtime with no file system must not import `node:fs` or `node:fs/promises`. Open it through `@clockgrove/grovestore/core`, which registers `https`, `memory` and `s3`.

Pass it per store with `openBlobStore(uri, { adapters: [myAdapter] })`, or once with `new StoreRegistry().registerAdapter(myAdapter)`. An adapter with a built-in's scheme replaces it.

The full type shapes are in the installed `dist/blob-store-core.d.ts` (the Node `BlobStore` and `StoreRegistry` are in `dist/blob-store.d.ts`) and the [adapters page](https://github.com/clockgrove/grovestore/blob/main/docs/adapters.md#write-your-own-adapter).
