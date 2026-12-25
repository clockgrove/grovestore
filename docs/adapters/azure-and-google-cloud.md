# Azure Blob and Google Cloud Storage

Both adapters support `put`, `get`, `has` and `stat`, including streaming and file transfers, and `getRangeUnverified` (`az` asks with `download(offset, count)`, `gs` with `createReadStream({ start, end })`). `stat` reads the blob's properties (`az`: `contentLength`, `lastModified`; `gs`: `size`, `updated`) without downloading it. They publish at `<prefix>/sha256/<hash>` with a create-only condition, so even concurrent writes leave an existing object untouched. Omit the prefix to use `sha256/<hash>`. Leave credentials and fragments out of the URI. `gs` takes one option, `cacheControl`; `az` takes `endpoint` ([Azure endpoints](azure.md#endpoints)) and `cacheControl`. With `cacheControl=immutable`, every blob the store writes carries `Cache-Control: public, max-age=31536000, immutable`, so a CDN in front of the bucket may cache it for ever. `immutable` is the only value; any other fails `invalid_input`. Without the option, writes set no `Cache-Control`. The store never rewrites the headers of a blob it holds: a `put` of a held blob, with `refresh` too, keeps the headers the object has (`refresh` on `az` and `gs` touches only metadata). See [Serve blobs through a CDN](../recipes/serve-blobs-through-a-cdn.md).

| Store | Install | Credential source answer |
| --- | --- | --- |
| `az://account/container/media` | `npm install @azure/storage-blob@^12.34.0` | `{ kind: "accountKey", accountKey }` with the base64 account key, or `{ kind: "sas", token }` with the SAS query string, with or without a leading `?` |
| `gs://my-bucket/media` | `npm install @google-cloud/storage@^9.1.0` | `{ kind: "serviceAccount", projectId, clientEmail, privateKey }` from the service account's `project_id`, `client_email` and PEM `private_key` |

Both schemes also accept `{ kind: "identity" }`. See [Profiles and platform identities](../concepts/profiles-and-platform-identities.md) for the additional SDK package, identity label and renewal behavior.

Both offer `list`, `remove` and `share` beside `put`, `get`, `has` and `stat`. How each does it, its retries and its resumable uploads: [Azure Blob](azure.md) and [Google Cloud Storage](google-cloud.md).

Opening the store loads only its SDKs. A missing SDK fails `unsupported` with `details.packages` and `details.install`. Supply a [credential source](../concepts/credential-sources.md) when opening. No answer fails `unauthenticated` and a wrong kind fails `credential_failed`. Both name the accepted kinds.

For `accountKey`, `sas` and `serviceAccount`, `describe()` reports the supplied identity, defaulting to the Azure account name, `sas` or the service account email. It includes `expiresAt` as a Date when known. For SAS this is the earlier of the token's `se` and the source's `expiresAt` when both are given. Reopen with a fresh credential after expiry.

## Upload links

Neither `az` nor `gs` has an `uploadLink`, and `describe()` reports `upload` as `unsupported` on both.

- `az`: a SAS signs no request header, so it cannot bind the body's size or SHA-256. Azure checks only an MD5 or CRC64 that the client chooses to send.
- `gs`: a V4 signed URL could bind the size and refuse an overwrite, but Cloud Storage checks only MD5 and CRC32C, never SHA-256. Other bytes could sit under the key, and no later upload through a link could replace them.

To accept an upload on these stores, receive the bytes in your app and call `putStream`, or use an `s3` store.
