# vercel-blob: Vercel Blob

`vercel-blob://<store id>/<prefix>?access=private|public` opens a Vercel Blob store. The store id is the one inside the store's read-write token (`vercel_blob_rw_<store id>_…`); a leading `store_` is accepted. Blobs are at `<prefix>/sha256/<hash>`, or `sha256/<hash>` with no prefix. The main entry registers `vercelBlobAdapter` by default; the `core` entry does not.

| Part | Rule |
| --- | --- |
| `access` | `private` (the default) or `public`. It must match the store: a private store takes `private`, a public store `public`. It is the only query option. |
| Others | Credentials, a port, a fragment or any other option fail `invalid_input`. |
| Install | `vercel-blob`: `npm install @vercel/blob@^3.0.1`. It is an optional peer, loaded only when a `vercel-blob` store opens. Missing, it fails `unsupported` with `details.packages` and `details.install`. |

## Credentials

| Answer | What it does |
| --- | --- |
| `{ kind: "bearer", token }` | The store's read-write token (`BLOB_READ_WRITE_TOKEN` on Vercel). Its store id must match the URI's, or the open fails `credential_failed`. |
| `{ kind: "identity" }` | The SDK uses the Vercel OIDC token (`VERCEL_OIDC_TOKEN`) with the URI's store id. With no OIDC token, the SDK falls back to `BLOB_READ_WRITE_TOKEN` from the environment and uses that token's store. So a `BLOB_READ_WRITE_TOKEN` of another store fails `credential_failed`, at open and on each call, even when an OIDC token is present. It needs no additional install. |

No answer fails `unauthenticated` when the store opens. `describe()` reports the answer's `identity`, else `store_<id>` for `bearer` and `vercel-oidc` for `identity`. The token never appears in an error.

## Behavior

The adapter offers `put`, `get`, `has`, `stat`, `list`, `remove`, `removeIf` and `getRangeUnverified` (an HTTP `Range` request), with streaming `putStream`, `getStream`, `putFile` and `getFile`.

| Aspect | `vercel-blob` behavior |
| --- | --- |
| `put` | Asks first with a metadata request (`head`) and skips the upload when the blob is held with the same size. Uploads overwrite (`allowOverwrite: true`, no random suffix) with content type `application/octet-stream`. A blob up to 100 MiB goes in one request. The SDK retries transient failures. The adapter buffers up to 8 MiB and reopens larger single-request sources on retry without an extra temporary file. A one-shot `putStream` above 8 MiB through 100 MiB fails with `unavailable` if it must be reopened. A larger one goes in 8 MiB parts, sent one at a time through multipart upload, and is completed only after the whole stream was read and verified. A failed, mismatched or aborted upload never shows under its key, and memory stays flat in both directions. |
| `refresh` | `put({ refresh: true })` uploads the bytes again, so the blob's `uploadedAt` (its write time) becomes current. |
| `get` | On a private store, reads with the cache bypassed (`useCache: false`). On a public store, reads go through Vercel's CDN. |
| `stat` | `size` and `modifiedAt`, which is the blob's `uploadedAt`. |
| `list` | Follows every page by cursor (a page holds at most 1000 blobs) under `<prefix>/sha256/`. `listEntries` gives `{ hash, identity: { modifiedAt, etag }, size }`. `list` takes no `after`. |
| `remove` | Asks with `head`, then deletes. It answers `false` when the blob was absent. |
| `removeIf` | Checks the condition against the metadata, then deletes with `ifMatch` set to the etag it checked. A write between the check and the delete keeps the blob (`kept`, `changed`). |

## Limits and consistency

- A blob may be up to 5 TB. A larger one fails `invalid_input`.
- A pathname may be up to 950 characters, so the prefix plus `sha256/` and the 64 hex digits must fit.
- A list page holds at most 1000 blobs and is followed by cursor. The Blob API promises no listing order, so `list` cannot resume from `after`.
- A private store keeps [files with names](../concepts/files-with-names.md). Each page of names is checked to ascend; if one does not, the call fails `unavailable` with `details.reason` `"order"` rather than give a wrong answer. The API takes no start key, so a `sweep` with `from` or `after` lists from the beginning and drops what comes before: do not split a sweep of a large store into parts.
- A public store keeps no files with names, and `openFiles` calls fail `unsupported`: the SDK cannot skip the CDN there, so a removed file could still be found, and anyone with a record's URL could read its name and metadata.
- Vercel caches blobs in its CDN (default cache max-age one month, at least 60 s). It documents that an overwritten or deleted blob can keep being served from cache for up to 60 seconds. Content-addressed bytes never change, so a cached read is still the right bytes. A removed public blob may stay readable for that long.

## Public and private stores

In a public store every blob is readable by anyone with its URL, `https://<store id>.public.blob.vercel-storage.com/<pathname>`. The pathname holds the content's hash, so anyone who knows the content can compute the URL and find the blob; see [A hash is not permission](../concepts/a-hash-is-not-permission.md). A public store's base URL also reads as an `https` store. A private store's blobs need the token to read.

## Errors

| Cause | Kind |
| --- | --- |
| A token the service refuses, a store that does not exist, or no credential the SDK can find | `unauthenticated` |
| A suspended store, an OIDC token from a disallowed environment, or a read refused with 403 by a token the service accepts | `forbidden` |
| A missing blob | `not_found` |
| A network failure, a rate limit or a 5xx | `unavailable` |
| A blob that is too large | `invalid_input` |

The blob host answers every refused read with a bare 403. On such a read the adapter makes one `head` call to the API, which tells a refused token apart: the read then fails `unauthenticated`, else `forbidden`.

Every error's `details` names `store` and `operation`.

## Transport and retries

The SDK sends with the global `fetch`, so the `fetch` and `idleTimeoutMs` options of `openBlobStore` and `StoreRegistry` do not apply to this store. The SDK retries a network failure or 5xx itself, up to 10 times with exponential backoff from about 1 s. The environment variable `VERCEL_BLOB_RETRIES` sets the count, and `0` turns retries off. A call's `signal` stops them.

## What it cannot do

- `share`: `describe()` reports it `unsupported`.
- `uploadLink`: `describe()` reports it `unsupported`.
- `list` with `after`: there is no resume, because the Blob API promises no listing order.
- Hide a public store's blobs from anyone who knows their content.
