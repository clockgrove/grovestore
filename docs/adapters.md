# Adapters

An adapter serves one URI scheme. GroveStore has seven built in, `az`, `file`, `gs`, `https`, `memory`, `s3` and `vercel-blob`, plus `r2` for a Worker's R2 binding, which you register, and you can register your own. This page gives each built-in adapter's exact behavior, then shows how to write an adapter and prove it.

- [file://](#file-a-local-folder)
- [https://](#https-a-web-host-read-only)
- [Azure Blob and Google Cloud Storage](#azure-blob-and-google-cloud-storage)
- [vercel-blob://](#vercel-blob-vercel-blob)
- [memory:](#memory-one-processs-memory)
- [s3://](#s3-aws-s3-and-cloudflare-r2)
- [r2://](#r2-an-r2-binding-in-a-worker)
- [Write your own adapter](#write-your-own-adapter)
- [Prove an adapter](#prove-an-adapter)

## file: a local folder

`file:///srv/media` keeps each blob at `/srv/media/sha256/<hash>`, as raw bytes.

| Aspect       | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations   | `put`, `get`, `has`, `list`, `remove`. `share` and `uploadLink` are absent.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Writes       | Write a temporary file in `<root>/sha256`, flush it to disk, then rename it onto the key. A blob already present is read and checked: a good one stays and its write time becomes now, a damaged one is replaced, so `refresh: true` changes nothing here. On Windows, when another program holds the blob open (the rename is refused), an intact stored blob counts as written without its write time renewed, and a damaged one fails `unavailable` with `details.inUse`. |
| Streams      | Native. `putStream` renames its temporary file onto the key only after the stream ends cleanly and removes it on any failure. `getStream` opens the file first, so an absent blob fails `not_found` before a stream is returned.                                                                                                                                                                                                                                             |
| Leftovers    | Each write removes files named `.<hash>.<uuid>.tmp` directly in `<root>/sha256` whose modification time is over 1 hour old, at most once every 5 minutes per opened store. These are left by a killed writer. A running write refreshes its file's modification time every 5 minutes, so a slow upload is kept, in any process. Age is read against the local clock, so a network folder whose clock is over an hour off can misjudge it.                                    |
| Range reads  | `getRangeUnverified` reads the file from `offset`. An absent blob fails `not_found` before a stream is returned.                                                                                                                                                                                                                                                                                                                                                             |
| `stat`       | The file's size and modification time, the same write time `listEntries` gives. `listEntries` also gives each blob's `size`.                                                                                                                                                                                                                                                                                                                                                 |
| `list`       | One directory pass over `<root>/sha256` that keeps the names that are 64-character hashes, sorts them and yields them in ascending order. It stats nothing; `listEntries` stats each blob as it yields it. With `after`, it keeps only the names greater than `after`. An absent folder lists nothing.                                                                                                                                                                       |
| `remove`     | `true` when a file was removed, `false` when there was none. On Windows, a file another program holds open is retried for about 175 ms, then fails `unavailable` with `details.inUse`.                                                                                                                                                                                                                                                                                       |
| Resumes      | None: `describe()` reports no `resumes` on `put`, and `putFile` with `resume` or `onResumeToken` fails `unsupported`.                                                                                                                                                                                                                                                                                                                                                        |
| Identity     | The OS user name. `auth` is `local`. It asks no credential source.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `describe()` | Probes `<root>/sha256`, or the nearest existing folder above it: read access for `get`, `has` and `list`, write access for `put` and `remove`, all `learnedBy: "probe"`. A read-only folder reports `put` as `denied`, and so does a root that is not a folder.                                                                                                                                                                                                              |
| Errors       | A missing file is `not_found`; `EACCES` or `EPERM` is `forbidden` when the folder refuses the access; on Windows a refused rename or delete (`EPERM`, `EACCES`, `EBUSY`) in a writable folder is `unavailable` with `details.inUse`, elsewhere `EPERM` or `EACCES` is `forbidden` and `EBUSY` falls under anything else; anything else is `unavailable` with `details.code`. A write into a folder that cannot exist is `unavailable`.                                       |
| URI          | A `file` URI that names no local path fails `invalid_input`. On Linux and macOS that includes a host other than `localhost`; on Windows a host names a UNC share (`file://server/share` is `\\server\share`).                                                                                                                                                                                                                                                                |

The folder is created on the first write. `list` reads the whole folder to yield the first hash in order, so the time to the first hash grows with the folder, and it holds the names after `after` while it sorts them: about 230 bytes each. `node scripts/list-memory.ts` measures this on 200,000 blobs (Node v26.15.0, Linux x64, AMD EPYC 9V74, local disk). `list` made no stat calls, gave the first hash after 463 ms and all of them in 548 ms, with a peak heap 45 MiB above the baseline. `listEntries` made one stat before its first entry (612 ms) and 200,000 in all, taking 6.2 s, with a peak of 47 MiB. `list` after the median hash gave its first hash after 425 ms, with a peak of 32 MiB.

Build URIs from paths with `pathToFileURL(path).href` from `node:url`, which handles Windows drive letters and characters that need escaping.

## https: a web host, read only

`https://cdn.example.com/media` reads each blob from `https://cdn.example.com/media/sha256/<hash>`.

| Aspect       | Behavior                                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations   | `get` (a GET) and `has` (a HEAD). Every write fails `unsupported`; `list`, `remove`, `share` and `uploadLink` are absent.                                                                                           |
| Resumes      | None: `putFile` with `resume` or `onResumeToken` fails `unsupported`, as every write does.                                                                                                                          |
| Credentials  | Never asks for one and never sends one. Identity is `anonymous`, `auth` is `none`.                                                                                                                                  |
| Redirects    | Followed by the adapter, up to 20 hops, to any `https` URL on any host. A redirect to another scheme is refused ([below](#reading-from-a-host-you-do-not-fully-trust)).                                             |
| Status codes | 200 is the blob. 404 or 410 is `not_found` (`has` answers `false`). 401 is `unauthenticated`. 403 is `forbidden`. Any other status, or a network failure, is `unavailable` with `details.status` and `details.url`. |
| Streams      | `getStream` streams the response body as it arrives and verifies it; an error status fails before a stream is returned. `get` collects the body.                                                                    |
| Range reads  | `getRangeUnverified` sends `Range: bytes=a-b`. A 206 is used as sent; a 200 means the server ignored the range, so the store skips and trims the whole body; a 416 is an empty range.                               |
| URI          | A username, password, query or fragment fails `invalid_input`. A trailing `/` is ignored.                                                                                                                           |
| Transport    | The `fetch` option of `openBlobStore` or `StoreRegistry` replaces the global `fetch`, for tests or a proxy.                                                                                                         |

`stat` sends a HEAD and reports `Content-Length` as `size`, and `Last-Modified` as `modifiedAt` when the host sends it. A host that sends no `Content-Length` makes `stat` fail `unsupported`.

Any static host or CDN that serves the `<base>/sha256/<hash>` layout works, including a public bucket URL in front of a store written through `s3://`.

### Reading from a host you do not fully trust

The adapter calls `fetch` with `redirect: "manual"` and follows redirects itself, up to 20 hops. A redirect to another `https` URL, on any host, is followed. A redirect whose target is not `https` (`http`, `file`, anything else) fails `unavailable` with `details.status` (the redirect status), `details.url` (the blob URL asked for) and `details.location` (the refused target, without credentials, query or fragment); the message names the refused scheme. More than 20 hops also fails `unavailable`. A `fetch` you pass in options receives `redirect: "manual"`; one that follows redirects on its own bypasses this check.

`maxGetBytes` limits what `get` reads into memory, on every store:

- `openBlobStore(uri, { maxGetBytes })` and `new StoreRegistry({ maxGetBytes })` take a positive safe integer; anything else fails `invalid_input` when the registry is built. Unset means no limit.
- A blob larger than the limit fails `unsupported` with `details.operation` (`"get"`), `details.hash` and `details.maxGetBytes`, as soon as more than that many bytes have arrived. The rest is not read: the read is cancelled.
- An `https` host whose `Content-Length` already says more fails before the body is read.
- An adapter without its own `getStream` hands back the whole blob from `get` first, so there the limit only stops the bytes being returned.
- `getStream`, `getFile` and `getRangeUnverified` are not limited, because they do not hold the blob in memory. Use them for big blobs.

What stays your job:

- GroveStore checks only the scheme of a redirect, not where it points. Blocking internal or private addresses is yours: loopback, private ranges, link-local metadata addresses such as 169.254.169.254, an `https` redirect or URI that points to them, and DNS that resolves to them. Pass a `fetch` of your own that refuses them, or apply a network policy.
- Choosing the host in the store URI.
- Limiting the bytes of `getStream` and `getFile`: count them, or pass a `signal`.
- TLS trust, which is the platform's CA store.

## Azure Blob and Google Cloud Storage

Both adapters support `put`, `get`, `has` and `stat`, including streaming and file transfers, and `getRangeUnverified` (`az` asks with `download(offset, count)`, `gs` with `createReadStream({ start, end })`). `stat` reads the blob's properties (`az`: `contentLength`, `lastModified`; `gs`: `size`, `updated`) without downloading it. They publish at `<prefix>/sha256/<hash>` with a create-only condition, so even concurrent writes leave an existing object untouched. Omit the prefix to use `sha256/<hash>`. Leave credentials and fragments out of the URI. `gs` takes one option, `cacheControl`; `az` takes `endpoint` (see Azure endpoints) and `cacheControl`. With `cacheControl=immutable`, every blob the store writes carries `Cache-Control: public, max-age=31536000, immutable`, so a CDN in front of the bucket may cache it for ever. `immutable` is the only value; any other fails `invalid_input`. Without the option, writes set no `Cache-Control`. The store never rewrites the headers of a blob it holds: a `put` of a held blob, with `refresh` too, keeps the headers the object has (`refresh` on `az` and `gs` touches only metadata). See [Serve blobs through a CDN](recipes.md#serve-blobs-through-a-cdn).

| Store                          | Install                                    | Credential source answer                                                                                                                               |
| ------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `az://account/container/media` | `npm install @azure/storage-blob@^12.34.0` | `{ kind: "accountKey", accountKey }` with the base64 account key, or `{ kind: "sas", token }` with the SAS query string, with or without a leading `?` |
| `gs://my-bucket/media`         | `npm install @google-cloud/storage@^9.1.0` | `{ kind: "serviceAccount", projectId, clientEmail, privateKey }` from the service account's `project_id`, `client_email` and PEM `private_key`         |

Both schemes also accept `{ kind: "identity" }`. See [Profiles and platform identities](concepts.md#profiles-and-platform-identities) for the additional SDK package, identity label and renewal behavior.

Both offer `list`, `remove` and `share` beside `put`, `get`, `has` and `stat`. On `gs` they behave as follows; `az` is in [Azure list, remove and share](#azure-list-remove-and-share).

| Aspect     | `gs` behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`     | Pages through the bucket listing under `<prefix>/sha256/` and follows every page (GCS returns at most 1000 names per page). With `after`, it sends `startOffset` as `<prefix>/sha256/<after>`. `listEntries` gives `{ hash, identity: { modifiedAt, generation }, size }`: `modifiedAt` is the object's `updated` in milliseconds and `generation` is its generation. There is no `etag`.                                                                                                                                       |
| `remove`   | Deletes the object. It answers `false` when the blob was absent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `refresh`  | `put({ refresh: true })` of a held blob patches its metadata, setting custom metadata `grovestore-refreshed` to the time, so `updated` (the write time) becomes current. Content type, storage class, encryption and generation stay. There is no new generation, so a versioned bucket keeps no extra version. A blob that is gone meanwhile is uploaded again.                                                                                                                                                                |
| `removeIf` | Reads the object's metadata, checks the condition, then deletes with `ifGenerationMatch` set to the generation it checked. A write between the check and the delete makes a new generation, so the blob stays and the answer is `{ status: "kept", reason: "changed" }`. An absent blob is kept with reason `missing`.                                                                                                                                                                                                          |
| `share`    | Answers `not_found` when the blob is absent, then returns a V4 signed URL in path style (`https://storage.googleapis.com/<bucket>/<object>?X-Goog-…`). Only `host` is signed, so a plain GET with no headers reads it. `contentType`, `fileName` and `disposition` are signed as `response-content-type` and `response-content-disposition`. How it is signed depends on the credential, as the next table shows. `describe()` reports `list`, `remove` and `share` as `unknown` until a call or a credential answer says more. |

| Credential                   | Signing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Longest link                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `{ kind: "serviceAccount" }` | Signed locally with the private key, so no extra IAM permission is needed. The reader gets what the service account can read, which needs `storage.objects.get`.                                                                                                                                                                                                                                                                                                                                                                                     | 604800 s (7 days), reported as `describe().operations.share.maxExpiresInS`. An answer's `expiresAt` that comes sooner shortens the link to its remaining whole seconds and sets `limitedBy: "credential"`; under 1 s left fails `expired`. |
| `{ kind: "identity" }`       | Signed through the IAM Credentials API `signBlob` as the identity's service account: an attached service account on Google Cloud, or workload identity federation with service account impersonation. It needs `iam.serviceAccounts.signBlob` on that service account (role `roles/iam.serviceAccountTokenCreator`, which an attached service account needs on itself) and the IAM Credentials API (`iamcredentials.googleapis.com`) enabled. A refused `signBlob` fails `forbidden`. It sends one extra request to `iamcredentials.googleapis.com`. | 43200 s (12 hours), because Google limits URLs signed with a system-managed key to 12 hours. Never shortened: `limitedBy` is absent.                                                                                                       |

A credential that cannot sign makes `share` fail `unsupported` with `details.operation` `"share"`. That covers user credentials from `gcloud auth application-default login` and workload identity federation without service account impersonation (no service account email). Use a service account key, or an identity that names a service account.

Opening the store loads only its SDKs. A missing SDK fails `unsupported` with `details.packages` and `details.install`. Supply a [credential source](concepts.md#credential-sources) when opening. No answer fails `unauthenticated` and a wrong kind fails `credential_failed`. Both name the accepted kinds.

For `accountKey`, `sas` and `serviceAccount`, `describe()` reports the supplied identity, defaulting to the Azure account name, `sas` or the service account email. It includes `expiresAt` as a Date when known. For SAS this is the earlier of the token's `se` and the source's `expiresAt` when both are given. Reopen with a fresh credential after expiry.

### Azure endpoints

`az://account/container[/prefix]?endpoint=<url>` sets the account's Blob service URL; the container is appended to it. The default is `https://<account>.blob.core.windows.net`. The account stays the URI host, because it names the account for account-key and SAS signing. `endpoint` and `cacheControl` are the options: any other, or an endpoint with a username, password, query or fragment, fails `invalid_input`. A trailing `/` is trimmed, and the endpoint may carry a port and a path. Percent-encoding the value is optional.

| Service                             | URI                                                                                      |
| ----------------------------------- | ---------------------------------------------------------------------------------------- |
| Azure Government                    | `az://account/container/media?endpoint=https://account.blob.core.usgovcloudapi.net`      |
| Azure China                         | `az://account/container/media?endpoint=https://account.blob.core.chinacloudapi.cn`       |
| Custom domain                       | `az://account/container/media?endpoint=https://files.example.com`                        |
| Azurite (emulator, account in path) | `az://devstoreaccount1/container/media?endpoint=http://127.0.0.1:10000/devstoreaccount1` |

The endpoint must be `https`. Plain `http` is accepted only for a loopback host (`localhost`, an IPv4 address in `127.0.0.0/8`, or `[::1]`); any other `http` host fails `invalid_input`. For Azurite use `{ kind: "accountKey", accountKey }` with the emulator's well-known `devstoreaccount1` key. `share` links are built on the endpoint. For `{ kind: "identity" }` in a sovereign cloud, `@azure/identity` takes its authority host from `AZURE_AUTHORITY_HOST`.

### Retries

`az` passes no retry options, so the Azure Storage SDK's default exponential retry policy applies: up to 4 tries per request, waiting longer each time (from 4 s, at most 120 s), on 500, 503 and network errors. 429 and other statuses are not retried. `putStream` and `putFile` upload through `uploadStream`, which buffers each block, so a retried request resends the same bytes. The adapter adds no retry loop.

On `gs` the SDK's own retries stay off, so upload memory stays flat. The adapter retries a request Google Cloud answers with 408, 429 or 5xx, and a connection refused, reset or closed before an answer arrives, at most 3 tries per call, waiting about 200 ms then 1 s (jittered), and stops at once when the call's `signal` aborts. This covers:

- `has`, `stat`, and `get`, `getStream` and `getRangeUnverified` up to the first byte. A failure mid-stream reaches the caller.
- Each page of `list` and `listEntries`, and the existence check of `share`.
- Create-only writes. A retry starts a new create-only upload session and reads the bytes again. `put` and `putFile` can, but a `putStream` body cannot be read again, so a failed `putStream` fails with the first error (`unavailable`) and stores nothing. To retry it, open a new stream. If an earlier try had already stored the blob, even when its answer was lost, the retry finds it held and succeeds, with one object stored.
- The requests that keep the records of named files (`openFiles`): their put, get, list and remove.

`remove` and `removeIf` are not retried, because a refused delete may have been applied. The idle timeout, failed credentials and other 4xx answers are not retried. After the last try the call fails `unavailable`, with `details.status` when Google Cloud answered. A dropped connection has none.

### Azure and Google Cloud upload links

Neither `az` nor `gs` has an `uploadLink`, and `describe()` reports `upload` as `unsupported` on both.

- `az`: a SAS signs no request header, so it cannot bind the body's size or SHA-256. Azure checks only an MD5 or CRC64 that the client chooses to send.
- `gs`: a V4 signed URL could bind the size and refuse an overwrite, but Cloud Storage checks only MD5 and CRC32C, never SHA-256. Other bytes could sit under the key, and no later upload through a link could replace them.

To accept an upload on these stores, receive the bytes in your app and call `putStream`, or use an `s3` store.

### Azure and Google Cloud resumable uploads

`putFile` with `onResumeToken` or `resume` keeps its parts between calls ([Carry a large upload on after a crash](recipes.md#carry-a-large-upload-on-after-a-crash)).

- `az`: each part is an uncommitted block on the blob, and its block id carries the part's SHA-256, which is how a resume checks it against the file. The blob appears when the block list is committed. `abandonUpload` resolves `false`: Azure cannot remove uncommitted blocks and drops them itself after a week, and `describe()` reports `removesParts: false` on `put`.
- `gs`: each part is a temporary object `<prefix>.parts/<hash>/<id>/<n>`, joined into the blob by `compose` and then deleted, so an upload has at most 32 parts and `partSize` is raised to fit. Listings skip these objects. `abandonUpload` deletes them and resolves `true`. The token holds no resumable session URI, which would be a credential.

### Azure list, remove and share

- `list` and `listEntries` stream List Blobs pages (continuation markers, up to 5,000 names per page) under `<prefix>/sha256/`. With `after`, the first request sends `startFrom` as `<prefix>/sha256/<after>`; a service version that ignores it still answers right, listing from the start. `listEntries` gives each blob's `hash`, `identity: { modifiedAt, etag }` and `size`.
- `remove` deletes the blob if it exists and returns `true`, or `false` when it was absent. `removeIf` reads the blob's properties, checks the condition, then deletes with `If-Match: <etag>`, so a write between the check and the delete keeps the blob (`kept`, `changed`). Deletes include the blob's snapshots.
- `put({ refresh: true })` of a held blob calls Set Blob Metadata with the blob's own metadata: `Last-Modified` and the ETag change, while content type and other properties, access tier and encryption stay. With blob versioning on it adds a version. A blob that is gone meanwhile is uploaded again.
- `share(hash, { expiresInS })` finds the blob (`not_found` when absent) and returns a read-only (`sp=r`) SAS URL. `contentType`, `fileName` and `disposition` are signed as `rsct` and `rscd`. The longest link is 604800 s (7 days), reported as `describe().operations.share.maxExpiresInS`; longer fails `invalid_input`.

What each credential can do:

| Credential   | `list`                   | `remove`                      | `share`                                                                                                                                                                                                                                               |
| ------------ | ------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accountKey` | allowed                  | allowed                       | A service SAS signed locally with the account key, with no request. An answer whose `expiresAt` comes sooner than the link shortens it with `limitedBy: "credential"`; under 1 s left fails `expired`. `describe()` reports `allowed` (`credential`). |
| `sas`        | needs `l` in `sp`        | needs `d` in `sp`             | Fails `forbidden` with `details.accepts: ["accountKey", "identity"]`: a SAS cannot sign another link. `describe()` reports `denied` (`credential`).                                                                                                   |
| `identity`   | Storage Blob Data Reader | Storage Blob Data Contributor | Requests a user delegation key (`Get User Delegation Key`) valid until the link expires and signs a user delegation SAS. A refused request fails `forbidden`. `describe()` reports `unknown` until a call shows.                                      |

A SAS's `sp` sets `list` and `remove` in `describe()` to `allowed` or `denied`; reading needs `r`, and writing `c` or `w`. An `identity` needs the `Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action` permission to share (the Storage Blob Delegator role, or Storage Blob Data Reader, Contributor or Owner, which include it). The link can read only what the identity can read, such as Storage Blob Data Reader on the container. A user delegation SAS lasts until it expires even if the token lapses, so the link is not shortened.

## vercel-blob: Vercel Blob

`vercel-blob://<store id>/<prefix>?access=private|public` opens a Vercel Blob store. The store id is the one inside the store's read-write token (`vercel_blob_rw_<store id>_…`); a leading `store_` is accepted. Blobs are at `<prefix>/sha256/<hash>`, or `sha256/<hash>` with no prefix. The main entry registers `vercelBlobAdapter` by default; the `core` entry does not.

| Part     | Rule                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `access` | `private` (the default) or `public`. It must match the store: a private store takes `private`, a public store `public`. It is the only query option.                                                   |
| Others   | Credentials, a port, a fragment or any other option fail `invalid_input`.                                                                                                                              |
| Install  | `vercel-blob`: `npm install @vercel/blob@^3.0.1`. It is an optional peer, loaded only when a `vercel-blob` store opens. Missing, it fails `unsupported` with `details.packages` and `details.install`. |

### Credentials

| Answer                      | What it does                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ kind: "bearer", token }` | The store's read-write token (`BLOB_READ_WRITE_TOKEN` on Vercel). Its store id must match the URI's, or the open fails `credential_failed`.                                                                                                                                                                                                                                  |
| `{ kind: "identity" }`      | The SDK uses the Vercel OIDC token (`VERCEL_OIDC_TOKEN`) with the URI's store id. With no OIDC token, the SDK falls back to `BLOB_READ_WRITE_TOKEN` from the environment and uses that token's store. So a `BLOB_READ_WRITE_TOKEN` of another store fails `credential_failed`, at open and on each call, even when an OIDC token is present. It needs no additional install. |

No answer fails `unauthenticated` when the store opens. `describe()` reports the answer's `identity`, else `store_<id>` for `bearer` and `vercel-oidc` for `identity`. The token never appears in an error.

### Behavior

The adapter offers `put`, `get`, `has`, `stat`, `list`, `remove`, `removeIf` and `getRangeUnverified` (an HTTP `Range` request), with streaming `putStream`, `getStream`, `putFile` and `getFile`.

| Aspect     | `vercel-blob` behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `put`      | Asks first with a metadata request (`head`) and skips the upload when the blob is held with the same size. Uploads overwrite (`allowOverwrite: true`, no random suffix) with content type `application/octet-stream`. A blob up to 100 MiB goes in one streamed request. A larger one goes in 8 MiB parts, sent one at a time through multipart upload, and is completed only after the whole stream was read and verified. A failed, mismatched or aborted upload never shows under its key, and memory stays flat in both directions. |
| `refresh`  | `put({ refresh: true })` uploads the bytes again, so the blob's `uploadedAt` (its write time) becomes current.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `get`      | On a private store, reads with the cache bypassed (`useCache: false`). On a public store, reads go through Vercel's CDN.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `stat`     | `size` and `modifiedAt`, which is the blob's `uploadedAt`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `list`     | Follows every page by cursor (a page holds at most 1000 blobs) under `<prefix>/sha256/`. `listEntries` gives `{ hash, identity: { modifiedAt, etag }, size }`. `list` takes no `after`.                                                                                                                                                                                                                                                                                                                                                 |
| `remove`   | Asks with `head`, then deletes. It answers `false` when the blob was absent.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `removeIf` | Checks the condition against the metadata, then deletes with `ifMatch` set to the etag it checked. A write between the check and the delete keeps the blob (`kept`, `changed`).                                                                                                                                                                                                                                                                                                                                                         |

### Limits and consistency

- A blob may be up to 5 TB. A larger one fails `invalid_input`.
- A pathname may be up to 950 characters, so the prefix plus `sha256/` and the 64 hex digits must fit.
- A list page holds at most 1000 blobs and is followed by cursor. The Blob API promises no listing order, so `list` cannot resume from `after`.
- A private store keeps [files with names](concepts.md#files-with-names). Each page of names is checked to ascend; if one does not, the call fails `unavailable` with `details.reason` `"order"` rather than give a wrong answer. The API takes no start key, so a `sweep` with `from` or `after` lists from the beginning and drops what comes before: do not split a sweep of a large store into parts.
- A public store keeps no files with names, and `openFiles` calls fail `unsupported`: the SDK cannot skip the CDN there, so a removed file could still be found, and anyone with a record's URL could read its name and metadata.
- Vercel caches blobs in its CDN (default cache max-age one month, at least 60 s). It documents that an overwritten or deleted blob can keep being served from cache for up to 60 seconds. Content-addressed bytes never change, so a cached read is still the right bytes. A removed public blob may stay readable for that long.

### Public and private stores

In a public store every blob is readable by anyone with its URL, `https://<store id>.public.blob.vercel-storage.com/<pathname>`. The pathname holds the content's hash, so anyone who knows the content can compute the URL and find the blob; see [A hash is not permission](concepts.md#a-hash-is-not-permission). A public store's base URL also reads as an `https` store. A private store's blobs need the token to read.

### Errors

| Cause                                                                                                                     | Kind              |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| A token the service refuses, a store that does not exist, or no credential the SDK can find                               | `unauthenticated` |
| A suspended store, an OIDC token from a disallowed environment, or a read refused with 403 by a token the service accepts | `forbidden`       |
| A missing blob                                                                                                            | `not_found`       |
| A network failure, a rate limit or a 5xx                                                                                  | `unavailable`     |
| A blob that is too large                                                                                                  | `invalid_input`   |

The blob host answers every refused read with a bare 403. On such a read the adapter makes one `head` call to the API, which tells a refused token apart: the read then fails `unauthenticated`, else `forbidden`.

Every error's `details` names `store` and `operation`.

### Transport and retries

The SDK sends with the global `fetch`, so the `fetch` and `idleTimeoutMs` options of `openBlobStore` and `StoreRegistry` do not apply to this store. The SDK retries a network failure or 5xx itself, up to 10 times with exponential backoff from about 1 s. The environment variable `VERCEL_BLOB_RETRIES` sets the count, and `0` turns retries off. A call's `signal` stops them.

### What it cannot do

- `share`: `describe()` reports it `unsupported`.
- `uploadLink`: `describe()` reports it `unsupported`.
- `list` with `after`: there is no resume, because the Blob API promises no listing order.
- Hide a public store's blobs from anyone who knows their content.

## s3: AWS S3 and Cloudflare R2

`s3://my-bucket/media?region=us-east-1` keeps each blob as the object `media/sha256/<hash>` in `my-bucket`. With no prefix (`s3://my-bucket`), the key is `sha256/<hash>`.

The adapter is built in. Its SDK is an optional peer dependency, imported only when an `s3` store opens. Install it with `npm install @aws-sdk/client-s3@^3.1194.0 @aws-sdk/lib-storage@^3.1194.0 @aws-sdk/s3-request-presigner@^3.1194.0`. Without it, opening an `s3` store fails `unsupported`. The error's `details.packages` lists each package's `name` and `version`, and `details.install` holds that command. The `SDK_PACKAGES.s3.base` array lists those names and version ranges.

### URI options

| Option              | Values                   | Default                                        |
| ------------------- | ------------------------ | ---------------------------------------------- |
| `endpoint`          | an `https` or `http` URL | AWS. Set it to the R2 account endpoint for R2. |
| `region`            | a region name            | `auto` with an `endpoint`, `us-east-1` without |
| `forcePathStyle`    | `true` or `false`        | the SDK's default                              |
| `conditionalWrites` | `true` or `false`        | `true`                                         |
| `cacheControl`      | `immutable`              | none: writes set no `Cache-Control`            |

For R2: `s3://my-bucket/media?endpoint=https://<account>.r2.cloudflarestorage.com&region=auto`.

AWS S3 and Cloudflare R2 are the stores this adapter is built for. Other S3-compatible services are listed, with what has been tested, in [S3-compatible services](#s3-compatible-services). A service that rejects `If-None-Match` needs `conditionalWrites=false`: see [Without conditional writes](#without-conditional-writes). An `http` endpoint and `forcePathStyle=true` suit a local S3 gateway.

Any other option, a username or password, a fragment, a missing bucket or an invalid option value fails `invalid_input`. The prefix is the URI path with its leading and trailing `/` removed and its percent-encoding decoded.

### Behavior

| Aspect          | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations      | `put`, `get`, `has`, `list`, `remove`, `share`, `uploadLink`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Credentials     | Accepts `key` (`id`, `secret`, optional `sessionToken` and `expiresAt`), [`profile` or `identity`](concepts.md#profiles-and-platform-identities). No answer, or a profile or identity for which the AWS SDK finds no credential, fails `unauthenticated`. An unsupported kind fails `credential_failed`. An already expired key fails `expired`. Once the held key's `expiresAt` passes, the adapter asks its sources again and signs the next request with the fresh key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Writes          | `put`, `putStream` and `putFile` upload through `@aws-sdk/lib-storage`, which switches to a multipart upload above its part size.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| No overwrite    | By default every write sends `If-None-Match: *` on `PutObject` and `CompleteMultipartUpload`. A 412 means the key exists: the write counts as done once `HeadObject` confirms the expected size, and a different size is `hash_mismatch`, because the stored object is damaged. Above 5 MiB, a `HeadObject` first skips the upload when the object is there with the right size. A held object of the right size is not read, so storing a blob again does not repair one with wrong bytes: remove it first. A 409 (a conflicting delete) restarts the write once from the start of the stream; a second 409 is `unavailable`. With `conditionalWrites=false` none of this applies: see [Without conditional writes](#without-conditional-writes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `share`         | Answers `not_found` when the blob is absent (a HEAD, with the ranged-GET fallback below), then signs a `GetObject` URL with `@aws-sdk/s3-request-presigner`. Only `host` is signed, so a plain GET with no headers reads it, from a browser or any HTTP client. `contentType`, `fileName` and `disposition` are signed as `response-content-type` and `response-content-disposition` query parameters. The longest link is 604800 s (7 days), reported as `maxExpiresInS`. A credential whose `expiresAt` comes sooner shortens the link to its remaining whole seconds and sets `limitedBy: "credential"`; under 1 s left fails `expired`. `describe()` reports `share` as `unknown` until a call or a credential answer says more.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `uploadLink`    | Presigns a `PutObject` URL with `@aws-sdk/s3-request-presigner` for `size` bytes under the hash. No request is sent and nothing checks that the blob is held. Signed headers: `host`, `content-length` (another size fails 403 `SignatureDoesNotMatch`), `if-none-match: *` (a held key answers 412 `PreconditionFailed`) and `x-amz-checksum-sha256` (other bytes fail 400 `BadDigest` where the service checks SHA-256). The link's `headers` are `{ "if-none-match": "*", "x-amz-checksum-sha256": "<base64 of the hash>" }`. With `cacheControl=immutable`, `headers` adds `"cache-control": "public, max-age=31536000, immutable"`, which the service stores with the blob. SigV4 never signs `cache-control`, so the link cannot bind it: a page that leaves it out, or sends another, writes the blob with that instead. The page sends exactly `headers`. The longest link is 604800 s (7 days), reported as `describe().operations.upload.maxExpiresInS`; a credential whose `expiresAt` comes sooner shortens it with `limitedBy: "credential"`, and under 1 s left fails `expired`. With `conditionalWrites=false` the store has no `uploadLink` and `describe()` reports `upload` as `unsupported`, because the service cannot refuse an overwrite. `describe()` reports `upload` as `unknown` until a call or a credential answer says more. The bucket's CORS must allow `PUT` from the page's origin with the headers `if-none-match` and `x-amz-checksum-sha256` (and `cache-control` with `cacheControl=immutable`, and `content-type` if the page sends one). |
| Resumes         | `putFile` with `onResumeToken` or `resume` uses a multipart upload that outlives the call. Parts are at least 5 MiB (but the last) and at most 10 000, so `partSize` is raised to fit; each is checked against the file by its SHA-256 checksum, or by its MD5 ETag on R2. The token's id is the multipart upload id. A call that is aborted or fails keeps the upload; `abandonUpload` aborts it and resolves `true`. A bucket lifecycle rule `AbortIncompleteMultipartUpload` clears uploads nobody continues or abandons. Without `onResumeToken` or `resume`, `putFile` uploads as in Writes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Reads           | `getStream` streams the object; `get` collects it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `refresh`       | `put({ refresh: true })` of a held blob copies the object onto itself (`CopyObject` with `MetadataDirective: REPLACE`), re-sending what a HEAD reports: content type, Cache-Control, Content-Disposition, Content-Encoding, Content-Language, user metadata, storage class and server-side encryption (SSE-S3, or SSE-KMS with its key). `LastModified` becomes current; a single-part object keeps its ETag and a multipart one gets a new one. The object's ACL resets to the bucket default. It needs `s3:GetObject` and `s3:PutObject`. A versioned bucket keeps the previous version. An object over 5 GiB, the `CopyObject` limit, fails `unsupported`; one in an archive storage class (Glacier Flexible Retrieval, Deep Archive) fails with the store's error until restored. An object that disappeared between the check and the copy is uploaded again; if it disappears again, the put fails `unavailable`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Range reads     | `getRangeUnverified` sends `GetObject` with `Range`; a 416 is an empty range.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `stat`          | `HeadObject`: `ContentLength` is the `size`, `LastModified` the `modifiedAt`. `listEntries` also gives each blob's `size`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `has`, `remove` | Use `HeadObject`. A HEAD that fails 400 or 403 has no body to name the error, so the adapter asks again with a ranged GET (`Range: bytes=0-0`): 404 is absent, 206 or 416 (an empty object) is present, any other error is mapped by its code. A 403 `AccessDenied` here carries `details.mayBeAbsent: true`, because a bucket that denies listing answers 403 for an absent key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `list`          | Pages through `ListObjectsV2` under `<prefix>/sha256/` and yields the keys that end in a 64-character hash, in ascending order. With `after`, the first request sends `StartAfter` as `<prefix>/sha256/<after>`. A directory bucket (`--x-s3`) does not list keys in ascending order and takes no `StartAfter`, so there `list` yields keys in the order S3 returns them, `after` fails `unsupported` and `describe()` reports no `resumes`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Checksums       | With an `endpoint`, the client sends and validates checksums only when required (`WHEN_REQUIRED`), which R2 needs. On AWS the SDK defaults apply.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Retries         | The SDK's `standard` retry mode with its defaults, which honours `Retry-After`. The adapter adds no retry loop.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `describe()`    | `auth` is `key`, `profile` or `identity`. For `key`, `identity` is the access key id, or on AWS (no `endpoint`) the caller ARN from STS `GetCallerIdentity` when it answers. `versioning` is `on` for `Enabled`, `off` for `Suspended`, no status or `NotImplemented` (as R2 answers), and `unknown` for any other failure. Operation states stay `unknown` until a call or a credential answer's `operations` shows them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### Without conditional writes

Some S3-compatible services do not take `If-None-Match` on a write. They answer 501 `NotImplemented`, or 400, and every write then fails `unavailable` with that `status`. For such a service, add `conditionalWrites=false` to the store URI: `s3://my-bucket/media?endpoint=https://s3.example.com&conditionalWrites=false`. Any value other than `true` or `false` fails `invalid_input`.

With `conditionalWrites=false`, no write sends `If-None-Match`. Before every upload, of any size, a `HeadObject` checks the key. An object of the right size counts as held and the upload is skipped. An object of a different size fails `hash_mismatch`. An absent object (404) starts the upload. Any other HEAD failure fails the put with its mapped error and uploads nothing; a 403 carries `details.mayBeAbsent: true`, so in this mode the credential needs to be able to tell an absent key (`s3:ListBucket` on AWS). In the ordinary case, with no other writer, storing a blob the store already holds still leaves it in place. `removeIf` still sends `If-Match` on `DeleteObject`.

What is lost is the server's check, which no client can repeat:

- A write that races another write of the same blob, or lands between the check and the upload, replaces the stored object instead of leaving it. The bytes are the same, but its ETag and `LastModified` change, a versioned bucket keeps another version, and a guard taken earlier for `removeIf` (`unchangedSince`) sees the blob changed and keeps it.
- An object of a different size written in that window is overwritten instead of failing `hash_mismatch`.
- The store has no `uploadLink`, and `describe()` reports `upload` as `unsupported`, because the service cannot refuse an overwrite through a link.
- Every write of 5 MiB or less costs one more request, the `HeadObject`. Above 5 MiB the check was already made.

### S3-compatible services

Each row says what has been shown for a service. `tested` means this package's own tests run the conformance suite against the service. `expected` means no test here has run against the service and nothing known says the adapter fails on it: the evidence names the documentation or report it rests on, or says that support for conditional writes is undocumented, in which case use `conditionalWrites=false` if writes fail. `not working` means a service is known to fail with the default options. Nothing `expected` has been run by this package's tests.

| Service                | Status        | Conditional writes                                                        | Evidence                                                                                                                                                                                                           | Date       |
| ---------------------- | ------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| AWS S3                 | `expected`    | yes: `If-None-Match` on `PutObject` and `CompleteMultipartUpload`         | AWS documentation (conditional writes, announced August 2024). The adapter is built against it and the offline stub mimics it. Not run against AWS by this package's tests.                                        | 2026-12-22 |
| Cloudflare R2          | `expected`    | yes, per the R2 documentation                                             | The release suite (`test/blob-store-r2.integration.test.ts`) runs against a live bucket weekly and before each release. No passing run is recorded here.                                                           | 2026-12-22 |
| MinIO                  | `expected`    | yes: `If-None-Match` on `PutObject`, per the MinIO documentation          | MinIO documentation. Not run by this package's tests.                                                                                                                                                              | 2026-12-22 |
| Supabase Storage       | `expected`    | unknown; use `conditionalWrites=false` if writes fail 501                 | Support for conditional writes is not documented. Not run by this package's tests.                                                                                                                                 | 2026-12-22 |
| Tigris                 | `expected`    | yes: documents `If-None-Match`                                            | Tigris documentation. Not run by this package's tests.                                                                                                                                                             | 2026-12-22 |
| Backblaze B2           | `not working` | no: reported to reject `If-None-Match`; use `conditionalWrites=false`     | A public report that Proxmox's S3 client fails on it. With `conditionalWrites=false` it is expected to work. Not run by this package's tests.                                                                      | 2026-12-22 |
| DigitalOcean Spaces    | `expected`    | unknown; use `conditionalWrites=false` if writes fail                     | Support for conditional writes is not documented. Not run by this package's tests.                                                                                                                                 | 2026-12-22 |
| Wasabi                 | `expected`    | unknown; use `conditionalWrites=false` if writes fail                     | Support for conditional writes is not documented. Not run by this package's tests.                                                                                                                                 | 2026-12-22 |
| Hetzner Object Storage | `expected`    | yes, unverified: built on Ceph RGW, which supports `If-None-Match` on PUT | Ceph RGW documentation. Not run by this package's tests.                                                                                                                                                           | 2026-12-22 |
| Versity Gateway        | `tested`      | yes                                                                       | Version 1.12.0, `test/blob-store-s3-versitygw.integration.test.ts`, run by `pnpm test:all` daily and before each release. The check `a second write of the same blob leaves the stored object untouched` shows it. | 2026-12-22 |
| SeaweedFS              | `tested`      | yes: a held key answers 412 to `PutObject` and `CompleteMultipartUpload`  | Version 4.59, `test/blob-store-s3-seaweedfs.integration.test.ts`, run by `pnpm test:all` daily and before each release, as is and with `conditionalWrites=false`.                                                  | 2026-12-22 |

Only the `tested` rows are run by this package's tests. To add evidence for another service, run the suite against it with [Check your own S3 endpoint](recipes.md#check-your-own-s3-endpoint).

### What an upload link enforces

An `uploadLink` signs three conditions: the size, no overwrite and the SHA-256. Whether the service holds the uploader to them is the service's behavior, so this table says what is known per service:

| Service             | Size           | Overwrite      | SHA-256                    | Evidence                                                                                                     |
| ------------------- | -------------- | -------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| AWS S3              | enforced (403) | enforced (412) | enforced (400 `BadDigest`) | AWS documentation: conditional writes and checksums. Not run by this package's tests.                        |
| Cloudflare R2       | expected       | expected       | expected                   | Cloudflare's documentation. Not run by this package's tests.                                                 |
| Versity Gateway     | enforced       | enforced       | enforced                   | `test/blob-store-s3-upload-link.integration.test.ts` uploads through a link and sees all three refused.      |
| SeaweedFS           | enforced       | enforced       | unknown                    | The suite's `upload link` check in `test/blob-store-s3-seaweedfs.integration.test.ts`; other bytes untested. |
| Other S3-compatible | unknown        | unknown        | unknown                    | A service that ignores `If-None-Match` or the checksum could take an overwrite or other bytes.               |

Confirm the bytes before you use them, whichever service you use: read the blob with `get` or a drained `getStream`, which fails `hash_mismatch` on other bytes, and `remove` it on `hash_mismatch`. [Upload links](concepts.md#upload-links) says how, and [Let a browser upload a blob](recipes.md#let-a-browser-upload-a-blob) is a runnable program.

### Errors

Errors mapped from an S3 answer carry `store`, `operation`, `identity`, `status` (the HTTP status) and `code` (the S3 error code) in `details`. Credential errors carry no `status` or `code`: a missing credential (`unauthenticated`) carries `store`, `operation`, `identity` and `accepts`; a lapsed one (`expired`) carries `store`, `operation` and `identity`; a source that fails or answers with the wrong kind (`credential_failed`) carries `source`, as in [the reference](reference.md#storeerror). A put that meets an object of a different size, or conflicts twice with a delete, fails `unavailable` with `status` and no `code`.

| S3 answer                                                       | Kind              |
| --------------------------------------------------------------- | ----------------- |
| `ExpiredToken`, `ExpiredTokenException`, `TokenRefreshRequired` | `expired`         |
| `InvalidAccessKeyId`, `SignatureDoesNotMatch`                   | `unauthenticated` |
| 403 or `AccessDenied`                                           | `forbidden`       |
| 404, `NoSuchKey`, `NotFound`, `NoSuchBucket`                    | `not_found`       |
| anything else                                                   | `unavailable`     |

### Custom transport

`createS3Adapter({ requestHandler })` returns an `s3` adapter whose client sends requests through that SDK request handler, such as a proxy agent or an in-memory stub in tests. Register it with the `adapters` option; it replaces the built-in `s3` adapter for that store. `s3Adapter` is the built-in instance, `createS3Adapter()` with no handler.

The repository's tests run this adapter offline against a scripted stub that answers as AWS and as R2 do, and against a pinned Versity Gateway binary that serves a real S3 API. The release suite also runs it against a live Cloudflare R2 bucket.

## r2: an R2 binding in a Worker

A Worker reaches its R2 bucket through a binding, with no S3 keys. `createR2Adapter(bucket)` turns the binding into a store adapter with scheme `r2`. It is not registered by default: pass it in `adapters`. Declare the binding under `r2_buckets` in the Worker's Wrangler config, and turn on the `nodejs_compat` flag.

`r2://files/uploads` keeps each blob as the object `uploads/sha256/<hash>`. The host is a label that errors and `describe()` show; the binding decides the bucket. The prefix is optional. The key layout is the `s3` adapter's, so an `s3` store over the same bucket and prefix, through R2's S3 API from Node, reads blobs the Worker wrote, and the reverse.

This Worker stores a file on `PUT` and serves it on `GET /<hash>`:

```ts
import {
  createR2Adapter,
  isStoreError,
  openBlobStore,
  type R2BucketBinding,
} from "@clockgrove/grovestore";

interface Env {
  FILES: R2BucketBinding;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const store = await openBlobStore("r2://files/uploads", {
      adapters: [createR2Adapter(env.FILES)],
    });
    if (request.method === "PUT") {
      const hash = await store.put(await request.blob());
      return new Response(hash, { status: 201 });
    }
    try {
      return new Response(await store.getStream(new URL(request.url).pathname.slice(1)));
    } catch (error) {
      if (isStoreError(error) && (error.kind === "not_found" || error.kind === "invalid_input"))
        return new Response("Not found", { status: 404 });
      throw error;
    }
  },
};
```

A malformed hash fails `invalid_input`; an absent blob fails `not_found`.

| Aspect     | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations | `get`, `has`, `list`, `put` and `remove`, with streams and range reads. `list` takes `after`. `share` and `uploadLink` are absent: a binding cannot presign, so use an `s3` store with R2 keys for links.                                                                                                                                                                                                                                                                                                     |
| Auth       | `identity`. It needs no credential.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Writes     | Create-only (`onlyIf: { etagDoesNotMatch: "*" }`): a held blob is never overwritten. A held blob of the same size counts as stored; one of a different size fails `hash_mismatch`. `put({ refresh: true })` rewrites a held blob, conditioned on its upload time.                                                                                                                                                                                                                                             |
| Names      | Keeps [files with names](concepts.md#files-with-names) under `<prefix>/metadata/`, in the `s3` layout, so an `s3` store on the same bucket and prefix finds the same files.                                                                                                                                                                                                                                                                                                                                   |
| `removeIf` | The binding's `delete` has no condition. The adapter retires the checked object with a conditional put of a 16-byte removal marker (custom metadata `grovestore-removing`), conditioned on the object's exact upload time, then deletes the marker. A write after the check makes it keep the blob (`kept`, `changed`). No write replaces a marker, so the delete takes only the marker.                                                                                                                      |
| Markers    | Reads, listings, `remove` and `removeIf` treat a marker as absent and leave it to the removal that put it there. A writer waits up to 12 s for a marker to go, then fails `unavailable`. A marker stays if the Worker died between the two calls; writes of that blob then fail until you delete its key (`<prefix>/sha256/<hash>`) from the bucket, with `env.BUCKET.delete(key)` or the dashboard. An `s3` store on the same bucket sees a marker as an object with other bytes. `remove` is unconditional. |

### Size limits

- Writes through a binding are single-part, so a blob is at most 5 GiB. Above that the adapter fails `unsupported` before any call. See [R2 limits](https://developers.cloudflare.com/r2/platform/limits/).
- A request body a Worker receives is at most 100 MB on the Free and Pro plans, 200 MB on Business and 500 MB on Enterprise by default. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/).
- A Worker has 128 MB of memory. `put` of a `Blob` or bytes holds the file in memory, so for a large file use `putStream` (hash and size known) and serve it with `getStream`, which streams.

## memory: one process's memory

Every `memory:` URI opens a new, empty store held in the process's memory. The rest of the URI is ignored (`memory:` and `memory://x` behave alike). Two opened stores share nothing, even from the same URI, and nothing outlives the store object.

| Aspect     | Behavior                                                                                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations | `put`, `get`, `has`, `list`, `remove`, with `stat`, streams, range reads, `listEntries` and `removeIf`. `share` and `uploadLink` are absent.                |
| Auth       | `local`, identity `process`. It needs no credential.                                                                                                        |
| Copies     | It copies bytes on `put` and on every read, so changing a buffer after `put`, or one `get` returned, does not change the stored blob.                       |
| Resumes    | `putFile` resumes from a token (parts of at least 1 byte, up to 10 000) and `abandonUpload` removes the parts. Parts live only as long as the store object. |
| Writes     | Storing a blob the store already holds makes its write time current, as `file` does.                                                                        |
| Runtimes   | It needs no file system, so it works in Cloudflare Workers. An adapter you register with scheme `memory` replaces it.                                       |

```ts
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const hash = await store.put("hello");
console.log(await store.has(hash)); // true

const other = await openBlobStore("memory:");
console.log(await other.has(hash)); // false
```

## Write your own adapter

An adapter is a `scheme` and an `open(uri, context)` that returns a `StoreBackend`. The backend offers an operation by having its method: `describe`, `get` and `has` are required, the rest optional.

This adapter keeps blobs in a `Map` and is complete. It copies what it is given and what it returns, because a caller may change its buffer after `put`, or the one `get` returned, and the stored blob must not change. Register it with the `adapters` option:

```ts
import { openBlobStore, StoreError } from "@clockgrove/grovestore";
import type { StoreAdapter } from "@clockgrove/grovestore";

const blobs = new Map<string, Uint8Array>();

const mapAdapter: StoreAdapter = {
  scheme: "map",
  open: () => ({
    describe: async () => ({ identity: "process", auth: "local" }),
    get: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", `No blob ${hash}`);
      return bytes.slice();
    },
    has: async (hash) => blobs.has(hash),
    put: async (hash, bytes) => {
      blobs.set(hash, bytes.slice());
    },
    list: async function* () {
      yield* blobs.keys();
    },
    remove: async (hash) => blobs.delete(hash),
  }),
};

const store = await openBlobStore("map://scratch", { adapters: [mapAdapter] });
const bytes = new TextEncoder().encode("hello");
const hash = await store.put(bytes);
console.log(hash); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
bytes[0] = 0;
(await store.get(hash))[0] = 0;
console.log(await store.blob(hash).text()); // hello
console.log(await store.remove?.(hash)); // true
console.log((await store.describe()).operations.share.state); // unsupported
```

The full shapes:

```ts
import type {
  AuthKind,
  BlobStat,
  CallOptions,
  CredentialAnswer,
  CredentialKind,
  ListOptions,
  OperationReport,
  PartUpload,
  RemoveCondition,
  RemoveResult,
  StoreEntry,
  BackendShareOptions,
  SharedLink,
  StoreOperation,
  UploadLink,
  UploadLinkOptions,
} from "@clockgrove/grovestore";

interface StoreAdapter {
  readonly scheme: string; // lowercase, without ":"
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

interface AdapterContext {
  credential(request: {
    accepts: CredentialKind[];
    operations: StoreOperation[];
  }): Promise<CredentialAnswer | undefined>;
  fetch: typeof fetch; // for HTTP, so a test can replace the transport; it fails a request that moves no bytes for idleTimeoutMs
  idleTimeoutMs?: number; // the configured idle timeout, for a client that does not use fetch
  maxGetBytes?: number; // the largest blob get may read into memory; unset means no limit
}

interface StoreBackend {
  describe(options?: CallOptions): Promise<{
    identity: string;
    auth: AuthKind;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
    versioning?: "on" | "off" | "unknown";
  }>;
  get(hash: string, options?: CallOptions): Promise<Uint8Array>; // throw a not_found StoreError when absent
  has(hash: string, options?: CallOptions): Promise<boolean>;
  put?(hash: string, bytes: Uint8Array, options?: CallOptions): Promise<void>;
  putStream?(
    hash: string,
    source: () => ReadableStream<Uint8Array>,
    options: { size: number; signal?: AbortSignal },
  ): Promise<void>;
  getStream?(
    hash: string,
    options?: CallOptions & { maxBytes?: number }, // maxBytes: set by a get under maxGetBytes; a backend that knows the size up front may fail unsupported early
  ): Promise<ReadableStream<Uint8Array>>;
  getRange?(hash: string, range: ByteRange, options?: CallOptions): Promise<RangeRead>; // { stream, start }
  list?(options?: ListOptions): AsyncIterable<string>; // with `after`, only hashes greater than it, ascending; needs resumesList
  stat?(hash: string, options?: CallOptions): Promise<BlobStat>; // from metadata; throw a not_found StoreError when absent
  listEntries?(options?: ListOptions): AsyncIterable<StoreEntry>;
  resumesList?: boolean; // set when list and listEntries honour `after` and yield ascending hashes
  removeIf?(hash: string, condition: RemoveCondition, options?: CallOptions): Promise<RemoveResult>;
  remove?(hash: string, options?: CallOptions): Promise<boolean>;
  shareMaxExpiresInS?: number; // the longest link `share` can make; the store refuses more
  shareResponseHeaders?: boolean; // set when `share` signs contentType and contentDisposition into its links
  share?(hash: string, options: BackendShareOptions): Promise<SharedLink>;
  parts?: PartUpload; // resumable uploads: parts that outlive the call, joined under the hash at the end
  uploadMaxExpiresInS?: number; // the longest link `uploadLink` can make; the store refuses more
  uploadLink?(hash: string, options: UploadLinkOptions): Promise<UploadLink>;
}
```

### In Workers

An adapter that needs no disk also works in Cloudflare Workers and other runtimes with no file system. Open it through the core entry (`@clockgrove/grovestore/core`, or `@clockgrove/grovestore` under the `workerd` condition) and pass it in `adapters`. The adapter must not import Node's file modules. The core registers `https`, `memory` and `s3`; `createR2Adapter(env.BUCKET)` builds the `r2` adapter for a binding (see [r2](#r2-an-r2-binding-in-a-worker)). See [Runtimes without a file system](reference.md#runtimes-without-a-file-system).

### What the store does for you

The store wraps your backend, so every adapter behaves the same:

- It validates every hash before your backend is called.
- `put` computes the hash and calls `backend.put(hash, bytes)`. Store the bytes under that hash.
- `get` and `getStream` results are checked against the hash ([Integrity](concepts.md#integrity)).
- `putStream(hash, source, { size })` gets a `source` that opens the verified body from its start. Call it again to restart a write. Its streams error `hash_mismatch` at their end instead of ending, so make nothing visible under the key unless a stream ended cleanly.
- `put` and `putStream` may resolve `"held"` when the store already held the blob and wrote none of its bytes, which lets `onProgress` report `skipped`; resolving nothing reports a plain transfer.
- A backend with only `put` still serves `putStream` and `putFile` (the store collects the verified bytes). A backend with only `putStream` still serves `put`. A backend without `getStream` serves `getStream` and `getFile` from `get`.
- `getRange(hash, { offset, length? })` returns `{ stream, start }`, where `start` is the byte the stream actually begins at: at most `offset`, and `0` when the server sent the whole blob. An `offset` at or past the end gives an empty stream with `start` equal to `offset`. An absent blob throws `not_found`. The store skips and trims to the range and does not verify it; a `start` past `offset` fails `unavailable`. With it, the store offers `getRangeUnverified` and `getFile` resumes a broken body.
- A backend without `stat` still serves `stat`: the store reads the blob through the verified stream (`getStream`, or `get`) and counts its bytes, with no `modifiedAt`, so it costs a full read. Add `stat` to answer from metadata. The store rejects an answer whose `size` is not a non-negative integer or whose `modifiedAt` is not finite as `unavailable`. A call to `stat` counts as `has` for what the store learns.
- `list` and `listEntries` take `after`, a hash to carry on from. The store rejects an `after` that is not 64 lowercase hex characters with `invalid_input`, and rejects any `after` with `unsupported` unless the backend sets `resumesList`; `describe().operations.list.resumes` reports it. A backend that sets it must honour `after` and yield ascending hashes. The store also drops any hash the backend yields that is not after `after`. Calls without `after` are unchanged.
- `parts` makes `putFile` resumable and adds `abandonUpload`; `describe()` reports `put` with `resumes: true` and your `removesParts`. `PartUpload` is `{ minPartBytes, maxPartBytes, maxParts, removesParts, begin, listParts, sendPart, complete, abandon }`. The store reads the file, picks a part size within your limits, hashes each part (sha256 and md5) and calls `begin(hash, size)` for an upload id, which must carry no credential because it goes in the caller's token. `listParts(hash, id)` returns the `StoredPart`s you hold (`{ number, size, sha256?, md5? }`, numbers from 1, checksums lowercase hex) and throws `not_found` when you know the upload is gone; where you cannot tell, return none and every part is sent again; give the checksum you can verify and omit the one you cannot, and a part with neither counts as missing. `sendPart(hash, id, part)` stores an `OutgoingPart` (`{ number, bytes, sha256, md5 }`, already checked against the file), replacing any part of that number. `complete(hash, id, parts)` joins parts 1 to n so the blob shows only now (resolve `"held"` when it was already there) and removes parts you keep apart. `abandon(hash, id)` removes the parts and resolves whether it could. The store compares what `listParts` returns with the file and sends again any part that differs, and fails `hash_mismatch` with `details.reason` `"changed"` when the file itself changed, so a backend only reports; it keeps the parts when a call is aborted or fails.
- A backend with neither `put` nor `putStream` makes every write fail `unsupported`.
- Every method gets the caller's `{ signal }` as its last argument (`putStream` gets `{ size, signal }`, `share` gets `{ expiresInS, signal }` plus `contentType` and `contentDisposition` when asked, and `uploadLink` gets `{ size, expiresInS, signal }`). A backend that ignores it still behaves: the store rejects an aborted call with the signal's reason itself, and errors the stream `source()` hands to `putStream`, so a conforming backend never commits an aborted write. Read `options.signal` to stop work early, for example to pass it to a client. Adapters written before `signal` existed keep working unchanged.
- Anything your backend or `open` throws that is not a `StoreError` becomes `unavailable` with the original as `cause`. A `StoreError` passes through unchanged.
- `describe()` reports a method you lack as `unsupported` by `adapter`, and an operation you have but did not report as `unknown` by `adapter`.
- `uri` and `describe().uri` have the username and password removed.

An adapter that needs a secret calls `context.credential({ accepts, operations })` and uses the answer ([Credential sources](concepts.md#credential-sources)). Registering an adapter for any built-in scheme replaces the built-in one.

## Prove an adapter

`runStoreSuite` runs the conformance checks against an adapter and reports each one. It needs no test framework, so it fits any runner.

```ts
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileAdapter, runStoreSuite } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "blobs-"));
const report = await runStoreSuite({
  adapter: fileAdapter,
  uri: pathToFileURL(root).href,
  // Writes raw bytes under a hash, past the store, so the suite can plant wrong bytes.
  place: async (hash, bytes) => {
    await mkdir(join(root, "sha256"), { recursive: true });
    await writeFile(join(root, "sha256", hash), bytes);
  },
});
console.log(report.passed); // true
console.log(report.checks.length); // 27
console.log(report.skipped.join(", ")); // put unsupported, share, upload link
```

The suite needs a `uri` it may write to when the adapter takes writes. Give `place` for a read-only store (the suite cannot seed it otherwise) and to let the suite check `hash_mismatch` with planted bytes. The suite checks `listEntries` and `removeIf` even when `list` and `remove` are absent. With `removeIf` alone it checks both cutoff outcomes. For [guarded removal](reference.md#guarded-removal), `place` must overwrite an existing blob even when the bytes match; without `place` the suite removes the blob and stores it again. The suite stores about 1,000 small blobs and one of 12 MiB. At the end it removes what it stored, if the store can remove. A check that needs something the store lacks is `skipped`, with the reason in its `error`. The checks:

| Check                   | Proves                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe`              | identity, auth and every operation's state are valid; optional methods match their reported states                                                                                                                                                                                                                                                                                              |
| `absent`                | `has` is `false` and `get` fails `not_found` for an absent hash                                                                                                                                                                                                                                                                                                                                 |
| `round trip`            | 0 B, 1 B and 1 MiB blobs read back the same; `put` is idempotent                                                                                                                                                                                                                                                                                                                                |
| `invalid hash`          | a malformed hash fails `invalid_input`                                                                                                                                                                                                                                                                                                                                                          |
| `put unsupported`       | a store without writes fails `put` with `unsupported` (skipped when it takes writes)                                                                                                                                                                                                                                                                                                            |
| `wrong bytes`           | planted wrong bytes fail `get` with `hash_mismatch` (needs `place`)                                                                                                                                                                                                                                                                                                                             |
| `stat`                  | `stat` gives each stored blob's size, and fails `not_found` for an absent blob. Where `listEntries` gives a `size`, it is right                                                                                                                                                                                                                                                                 |
| `list`                  | `list` yields what was stored, as 64-character hashes. When available, `listEntries` gives each a modification time                                                                                                                                                                                                                                                                             |
| `long list`             | `list` and `listEntries` yield all of 1,001 blobs, so more than one page                                                                                                                                                                                                                                                                                                                        |
| `resume list`           | with 3 blobs stored, `list` and `listEntries` are strictly ascending, `after` the middle hash yields exactly the later ones in order, `after` the highest yields nothing, and `after: "not-a-hash"` fails `invalid_input` (skipped unless `describe()` reports `operations.list.resumes`)                                                                                                       |
| `remove`                | `remove` answers `true`, then `false`, and the blob is gone. When available, `removeIf` respects a cutoff, keeps a rewrite (needs `listEntries`) and deletes an unchanged blob                                                                                                                                                                                                                  |
| `put stream`            | `putStream` stores 0 B, 1 B and 1 MiB blobs                                                                                                                                                                                                                                                                                                                                                     |
| `stream mismatch`       | wrong bytes or a wrong size fail `hash_mismatch` and leave the key empty or unchanged                                                                                                                                                                                                                                                                                                           |
| `upload in progress`    | a 12 MiB blob is absent until its upload ends, then reads back the same                                                                                                                                                                                                                                                                                                                         |
| `broken upload`         | a source that breaks part-way fails `invalid_input` and leaves nothing under the key                                                                                                                                                                                                                                                                                                            |
| `put unhashed`          | `put` of a stream stores 0 B and 1 MiB streams under their hash; a stream that breaks, passes `maxSize` or is aborted leaves nothing under the key and no temporary file                                                                                                                                                                                                                        |
| `share`                 | a shared link reads back the exact bytes; an absent hash fails `not_found`; an `expiresInS` of 0, or above `maxExpiresInS`, fails `invalid_input` ; an unknown option and `disposition: "download"` fail `invalid_input`; when the store takes the options, a link made with a content type, a file name and `attachment` answers with those headers (skipped when the store offers no `share`) |
| `upload link`           | a link stores the exact bytes; a body of another size is refused and leaves nothing; a second upload through a link is refused; an `expiresInS` of 0, or above `maxExpiresInS`, or a negative `size` fails `invalid_input` (skipped when the store offers no `uploadLink`). The suite's `fetch` option also serves upload links                                                                 |
| `get stream`            | `getStream` returns the bytes, fails `not_found` when absent, and errors on planted wrong bytes                                                                                                                                                                                                                                                                                                 |
| `range`                 | `getRangeUnverified` returns slices, to-end, past-end and empty ranges, fails `not_found` when absent and `invalid_input` for a bad range, and returns planted wrong bytes unverified (skipped when the store offers no range read)                                                                                                                                                             |
| `files`                 | `putFile` and `getFile` round-trip; a mismatch leaves no file and no temporary file                                                                                                                                                                                                                                                                                                             |
| `abort before the call` | every method called with an already aborted signal rejects with its reason                                                                                                                                                                                                                                                                                                                      |
| `abort put stream`      | an aborted `putStream` rejects with the reason and leaves nothing under the key                                                                                                                                                                                                                                                                                                                 |
| `abort get stream`      | an aborted `getStream` errors its stream with the reason                                                                                                                                                                                                                                                                                                                                        |
| `abort list`            | an aborted `list` or `listEntries` ends with the reason                                                                                                                                                                                                                                                                                                                                         |
| `abort get file`        | an aborted `getFile` rejects with the reason and leaves the target path and its folder untouched                                                                                                                                                                                                                                                                                                |
| `every error kind`      | with `withStoreFaults`, every error kind injected on `open`, `describe`, `get`, `has` and `put` reaches the caller as that kind                                                                                                                                                                                                                                                                 |

To test how your app handles failures, see [Test your error handling](recipes.md#test-your-error-handling), which uses `withStoreFaults`.
