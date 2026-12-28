# Google Cloud Storage

How `gs` differs from `az`. Install, credentials and what both do are in [Azure Blob and Google Cloud Storage](azure-and-google-cloud.md).

## List, remove and share

| Aspect | `gs` behavior |
| --- | --- |
| `list` | Pages through the bucket listing under `<prefix>/sha256/` and follows every page (GCS returns at most 1000 names per page). With `after`, it sends `startOffset` as `<prefix>/sha256/<after>`. `listEntries` gives `{ hash, identity: { modifiedAt, generation }, size }`: `modifiedAt` is the object's `updated` in milliseconds and `generation` is its generation. There is no `etag`. |
| `remove` | Deletes the object. It answers `false` when the blob was absent. |
| `refresh` | `put({ refresh: true })` of a held blob patches its metadata, setting custom metadata `grovestore-refreshed` to the time, so `updated` (the write time) becomes current. Content type, storage class, encryption and generation stay. There is no new generation, so a versioned bucket keeps no extra version. A blob that is gone meanwhile is uploaded again. |
| `removeIf` | Reads the object's metadata, checks the condition, then deletes with `ifGenerationMatch` set to the generation it checked. A write between the check and the delete makes a new generation, so the blob stays and the answer is `{ status: "kept", reason: "changed" }`. An absent blob is kept with reason `missing`. |
| `share` | Answers `not_found` when the blob is absent, then returns a V4 signed URL in path style (`https://storage.googleapis.com/<bucket>/<object>?X-Goog-…`). Only `host` is signed, so a plain GET with no headers reads it. `contentType`, `fileName` and `disposition` are signed as `response-content-type` and `response-content-disposition`. How it is signed depends on the credential, as the next table shows. `describe()` reports `list`, `remove` and `share` as `unknown` until a call or a credential answer says more. |

| Credential | Signing | Longest link |
| --- | --- | --- |
| `{ kind: "serviceAccount" }` | Signed locally with the private key, so no extra IAM permission is needed. The reader gets what the service account can read, which needs `storage.objects.get`. | 604800 s (7 days), reported as `describe().operations.share.maxExpiresInS`. An answer's `expiresAt` that comes sooner shortens the link to its remaining whole seconds and sets `limitedBy: "credential"`; under 1 s left fails `expired`. |
| `{ kind: "identity" }` | Signed through the IAM Credentials API `signBlob` as the identity's service account: an attached service account on Google Cloud, or workload identity federation with service account impersonation. It needs `iam.serviceAccounts.signBlob` on that service account (role `roles/iam.serviceAccountTokenCreator`, which an attached service account needs on itself) and the IAM Credentials API (`iamcredentials.googleapis.com`) enabled. A refused `signBlob` fails `forbidden`. It sends one extra request to `iamcredentials.googleapis.com`. | 43200 s (12 hours), because Google limits URLs signed with a system-managed key to 12 hours. Never shortened: `limitedBy` is absent. |

A credential that cannot sign makes `share` fail `unsupported` with `details.operation` `"share"`. That covers user credentials from `gcloud auth application-default login` and workload identity federation without service account impersonation (no service account email). Use a service account key, or an identity that names a service account.

## Retries

On `gs` the SDK's own retries stay off, so upload memory stays flat. The adapter retries a request Google Cloud answers with 408, 429 or 5xx, and a connection refused, reset or closed before an answer arrives, at most 3 tries per request, waiting about 200 ms then 1 s (jittered), and stops at once when the call's `signal` aborts. This covers:

- `has`, `stat`, and `get`, `getStream` and `getRangeUnverified` up to the first byte. A failure mid-stream reaches the caller.
- Each page of `list` and `listEntries`, and the existence check of `share`.
- Create-only writes. For uploads split into 4 MiB parts, `put`, `putStream` and `putFile` retry each buffered part in the same session, including the last. If the final connection drops, the adapter checks whether the blob was stored before resending it. If those retries fail, the upload stops. When a retry needs a new session, `put` and `putFile` can read the bytes again. A `putStream` body cannot be read again, so open a new stream to retry after an `unavailable` error. If an earlier try had already stored the blob, even when its answer was lost, the retry finds it held and succeeds, with one object stored.
- The requests that keep the records of named files (`openFiles`): their put, get, list and remove.

`remove` and `removeIf` are not retried, because a refused delete may have been applied. The idle timeout, failed credentials and other 4xx answers are not retried. After the last try the call fails `unavailable`, with `details.status` when Google Cloud answered. A dropped connection has none.

## Resumable uploads

`putFile` with `onResumeToken` or `resume` keeps its parts between calls ([Carry a large upload on after a crash](../recipes/carry-a-large-upload-on-after-a-crash.md)).

Each part is a temporary object `<prefix>.parts/<hash>/<id>/<n>`, joined into the blob by `compose` and then deleted, so an upload has at most 32 parts and `partSize` is raised to fit. Listings skip these objects. `abandonUpload` deletes them and resolves `true`. The token holds no resumable session URI, which would be a credential.
