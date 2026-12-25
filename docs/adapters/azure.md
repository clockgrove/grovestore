# Azure Blob

How `az` differs from `gs`. Install, credentials and what both do are in [Azure Blob and Google Cloud Storage](azure-and-google-cloud.md).

## Endpoints

`az://account/container[/prefix]?endpoint=<url>` sets the account's Blob service URL; the container is appended to it. The default is `https://<account>.blob.core.windows.net`. The account stays the URI host, because it names the account for account-key and SAS signing. `endpoint` and `cacheControl` are the options: any other, or an endpoint with a username, password, query or fragment, fails `invalid_input`. A trailing `/` is trimmed, and the endpoint may carry a port and a path. Percent-encoding the value is optional.

| Service | URI |
| --- | --- |
| Azure Government | `az://account/container/media?endpoint=https://account.blob.core.usgovcloudapi.net` |
| Azure China | `az://account/container/media?endpoint=https://account.blob.core.chinacloudapi.cn` |
| Custom domain | `az://account/container/media?endpoint=https://files.example.com` |
| Azurite (emulator, account in path) | `az://devstoreaccount1/container/media?endpoint=http://127.0.0.1:10000/devstoreaccount1` |

The endpoint must be `https`. Plain `http` is accepted only for a loopback host (`localhost`, an IPv4 address in `127.0.0.0/8`, or `[::1]`); any other `http` host fails `invalid_input`. For Azurite use `{ kind: "accountKey", accountKey }` with the emulator's well-known `devstoreaccount1` key. `share` links are built on the endpoint. For `{ kind: "identity" }` in a sovereign cloud, `@azure/identity` takes its authority host from `AZURE_AUTHORITY_HOST`.

## Retries

`az` passes no retry options, so the Azure Storage SDK's default exponential retry policy applies: up to 4 tries per request, waiting longer each time (from 4 s, at most 120 s), on 500, 503 and network errors. 429 and other statuses are not retried. `putStream` and `putFile` upload through `uploadStream`, which buffers each block, so a retried request resends the same bytes. The adapter adds no retry loop.

## Resumable uploads

`putFile` with `onResumeToken` or `resume` keeps its parts between calls ([Carry a large upload on after a crash](../recipes/carry-a-large-upload-on-after-a-crash.md)).

Each part is an uncommitted block on the blob, and its block id carries the part's SHA-256, which is how a resume checks it against the file. The blob appears when the block list is committed. `abandonUpload` resolves `false`: Azure cannot remove uncommitted blocks and drops them itself after a week, and `describe()` reports `removesParts: false` on `put`.

## List, remove and share

- `list` and `listEntries` stream List Blobs pages (continuation markers, up to 5,000 names per page) under `<prefix>/sha256/`. With `after`, the first request sends `startFrom` as `<prefix>/sha256/<after>`; a service version that ignores it still answers right, listing from the start. `listEntries` gives each blob's `hash`, `identity: { modifiedAt, etag }` and `size`.
- `remove` deletes the blob if it exists and returns `true`, or `false` when it was absent. `removeIf` reads the blob's properties, checks the condition, then deletes with `If-Match: <etag>`, so a write between the check and the delete keeps the blob (`kept`, `changed`). Deletes include the blob's snapshots.
- `put({ refresh: true })` of a held blob calls Set Blob Metadata with the blob's own metadata: `Last-Modified` and the ETag change, while content type and other properties, access tier and encryption stay. With blob versioning on it adds a version. A blob that is gone meanwhile is uploaded again.
- `share(hash, { expiresInS })` finds the blob (`not_found` when absent) and returns a read-only (`sp=r`) SAS URL. `contentType`, `fileName` and `disposition` are signed as `rsct` and `rscd`. The longest link is 604800 s (7 days), reported as `describe().operations.share.maxExpiresInS`; longer fails `invalid_input`.

What each credential can do:

| Credential | `list` | `remove` | `share` |
| --- | --- | --- | --- |
| `accountKey` | allowed | allowed | A service SAS signed locally with the account key, with no request. An answer whose `expiresAt` comes sooner than the link shortens it with `limitedBy: "credential"`; under 1 s left fails `expired`. `describe()` reports `allowed` (`credential`). |
| `sas` | needs `l` in `sp` | needs `d` in `sp` | Fails `forbidden` with `details.accepts: ["accountKey", "identity"]`: a SAS cannot sign another link. `describe()` reports `denied` (`credential`). |
| `identity` | Storage Blob Data Reader | Storage Blob Data Contributor | Requests a user delegation key (`Get User Delegation Key`) valid until the link expires and signs a user delegation SAS. A refused request fails `forbidden`. `describe()` reports `unknown` until a call shows. |

A SAS's `sp` sets `list` and `remove` in `describe()` to `allowed` or `denied`; reading needs `r`, and writing `c` or `w`. An `identity` needs the `Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action` permission to share (the Storage Blob Delegator role, or Storage Blob Data Reader, Contributor or Owner, which include it). The link can read only what the identity can read, such as Storage Blob Data Reader on the container. A user delegation SAS lasts until it expires even if the token lapses, so the link is not shortened.
