# Cloud stores

## Contents

- [URIs and packages](#uris-and-packages)
- [R2 binding in a Worker](#r2-binding-in-a-worker)
- [Credential sources](#credential-sources)
- [Which answer to give](#which-answer-to-give)
- [Resumable uploads](#resumable-uploads)
- [Vercel Blob limits and what it cannot do](#vercel-blob-limits-and-what-it-cannot-do)
- [Reuse one setup for many stores](#reuse-one-setup-for-many-stores)
- [Notifications](#notifications)
- [Check a new setup](#check-a-new-setup)

## URIs and packages

| Store         | URI                                                                                    |
| ------------- | -------------------------------------------------------------------------------------- |
| AWS S3        | `s3://my-bucket/media?region=us-east-1`                                                |
| Cloudflare R2 | `s3://my-bucket/media?endpoint=https://<account>.r2.cloudflarestorage.com&region=auto` |
| Azure Blob    | `az://account/container/media`                                                         |
| Google Cloud  | `gs://my-bucket/media`                                                                 |
| Vercel Blob   | `vercel-blob://<store id>/media?access=private`                                        |

For `az`, `?endpoint=<url>` sets the account's Blob service URL, default `https://<account>.blob.core.windows.net`; the account stays the URI host. Azure Government: `az://account/container/media?endpoint=https://account.blob.core.usgovcloudapi.net`. Azure China: `az://account/container/media?endpoint=https://account.blob.core.chinacloudapi.cn`. Custom domain: `az://account/container/media?endpoint=https://files.example.com`. Azurite, with the account in the path and its well-known `devstoreaccount1` `accountKey`: `az://devstoreaccount1/container/media?endpoint=http://127.0.0.1:10000/devstoreaccount1`. The endpoint must be `https`; `http` is accepted only for a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`), else `invalid_input`. `share` links use the endpoint. `az` also takes `cacheControl`. For `identity` in a sovereign cloud, set `AZURE_AUTHORITY_HOST`.

For `vercel-blob`, the host is the store id, the one in the read-write token `vercel_blob_rw_<store id>_...` (a leading `store_` is accepted). `?access=private|public` defaults to `private` and must match the store's access.

The path is an optional prefix. Blobs are at `<prefix>/sha256/<hash>`, so a public address for the same bucket is also an `https` store.

On `s3`, `az` and `gs`, `cacheControl=immutable` (the only value; any other fails `invalid_input`) writes every blob with `Cache-Control: public, max-age=31536000, immutable`, so a CDN may cache it for ever; `gs` takes no other option. Blobs already stored keep their headers, and a `put` or `refresh` of a held blob does not change them. Without the option, writes set no `Cache-Control`.

Name the S3 region: without it the store uses `us-east-1`. The `s3` options are `endpoint`, `region`, `forcePathStyle`, `conditionalWrites` and `cacheControl`; any other fails `invalid_input`. Set `conditionalWrites=false` for an S3-compatible service whose writes fail 501 or 400 on `If-None-Match`: the store then checks with a HEAD before each upload, so a write that races another of the same blob can replace the object instead of leaving it.

Install the SDK for the store:

- `s3`: `npm install @aws-sdk/client-s3@^3.1194.0 @aws-sdk/lib-storage@^3.1194.0 @aws-sdk/s3-request-presigner@^3.1194.0`
- `az`: `npm install @azure/storage-blob@^12.34.0`
- `gs`: `npm install @google-cloud/storage@^9.1.0`
- `vercel-blob`: `npm install @vercel/blob@^3.0.1` (loaded only when such a store opens)

If the installed GroveStore wants other versions, `error.details.install` says so. Prefer it to this list.

## R2 binding in a Worker

`createR2Adapter(env.BUCKET)` builds an `r2` adapter over a Worker's R2 binding, which needs no S3 keys and no credential source. Pass it in `adapters: [...]` to `openBlobStore` or `registerAdapter`; it is not registered by default. The URI is `r2://<label>/<prefix>`: the label shows in errors and `describe()`, the binding decides the bucket, and the prefix is optional. Blobs are at `<prefix>/sha256/<hash>`, as in `s3`, so an `s3` store over the same bucket and prefix reads them.

- Writes never overwrite a held blob; a held blob of another size fails `hash_mismatch`.
- `removeIf` briefly puts a 16-byte removal marker on the object; reads and listings ignore it, and an `s3` store may see it for a few milliseconds.
- `openFiles` works, and an `s3` store over the same bucket and prefix finds the same files.
- `share` and `uploadLink` are unsupported: a binding cannot presign. Use an `s3` store with R2 keys for links.
- A blob is at most 5 GiB (`unsupported` above). A Worker has 128 MB of memory and a request body is at most 100 MB (Free, Pro), 200 MB (Business) or 500 MB (Enterprise): `putStream` large files and serve with `getStream`.

Full example: https://github.com/clockgrove/grovestore/blob/main/docs/adapters.md#r2-an-r2-binding-in-a-worker

## Credential sources

A source has a `name` and a `resolve(request)` that returns one answer, or `undefined` to let the next source try. The first answer wins.

```ts
import { openBlobStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async ({ scheme }) => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (scheme !== "s3" || !id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const uri = `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com&region=auto`;
const store = await openBlobStore(uri, { credentialSources: [fromEnvironment] });
const hash = await store.put("voice memo");
console.log(await store.has(hash)); // true
```

Return `undefined` when a variable is missing. An answer with empty strings turns a clear `unauthenticated` into a confusing signature error.

## Which answer to give

| Scheme | Situation                                  | Answer                                                                                        |
| ------ | ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `s3`   | an access key (always for R2)              | `{ kind: "key", id, secret, sessionToken?, expiresAt? }`                                      |
| `s3`   | a developer signed in to a named profile   | `{ kind: "profile", profile }`, after `npm install @aws-sdk/credential-provider-ini@^3.974.2` |
| `s3`   | running on AWS, or the SDK's default chain | `{ kind: "identity" }`, after `npm install @aws-sdk/credential-provider-node@^3.973.2`        |
| `az`   | a storage account key                      | `{ kind: "accountKey", accountKey }`                                                          |
| `az`   | a SAS token                                | `{ kind: "sas", token }`                                                                      |
| `az`   | a managed identity or `az login`           | `{ kind: "identity" }`, after `npm install @azure/identity@^4.14.1`                           |
| `gs`   | a service account key                      | `{ kind: "serviceAccount", projectId, clientEmail, privateKey }`                              |
| `gs`   | Application Default Credentials            | `{ kind: "identity" }`, after `npm install google-auth-library@^11.4.1`                       |
| `vercel-blob` | a read-write token | `{ kind: "bearer", token: process.env.BLOB_READ_WRITE_TOKEN }`; its store id must match the URI, else `credential_failed` |
| `vercel-blob` | running on Vercel (OIDC) | `{ kind: "identity" }`; the SDK uses `VERCEL_OIDC_TOKEN` with the URI's store id; a `BLOB_READ_WRITE_TOKEN` of another store in the environment fails `credential_failed` |

For `vercel-blob`, return `undefined` when the variable is missing.

### Azure permissions

| Credential   | `list`                                    | `remove`                                      | `share`                                                                                        |
| ------------ | ----------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `accountKey` | allowed                                   | allowed                                       | signed locally; shortened to the answer's `expiresAt`                                          |
| `sas`        | needs `l` in `sp`                         | needs `d` in `sp`                             | `forbidden`, `details.accepts: ["accountKey", "identity"]`                                     |
| `identity`   | Storage Blob Data Reader                  | Storage Blob Data Contributor                 | needs `generateUserDelegationKey` (Storage Blob Delegator, or Data Reader, Contributor, Owner) |

An `identity` link can read only what the identity can read, and it is not shortened when the token lapses. Reading needs `r` in a SAS and writing `c` or `w`.

`az` has no `uploadLink`, and `describe()` reports `upload` as `unsupported`: a SAS signs no request header, so it cannot bind the body's size or SHA-256, and Azure checks only an MD5 or CRC64 the client sends. Receive the bytes in the app and `putStream`, or use an `s3` store.

Prefer `identity` in production where the platform has one: there is no secret to store or rotate.

`gs` has no `uploadLink` either (`upload` is `unsupported`): Cloud Storage checks only MD5 and CRC32C, never SHA-256, so other bytes could sit under the key, and no later link could replace them. Receive the bytes in the app and `putStream`, or use an `s3` store.

What `gs` `share` needs from each credential:

| Credential        | Signing                                                                                             | Needs                                                                                                                                                                    | Longest link |
| ----------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| `serviceAccount`  | locally with the private key                                                                        | no extra IAM permission; the reader gets what the service account can read (`storage.objects.get`)                                                                         | 604800 s     |
| `identity`        | IAM Credentials API `signBlob` as the identity's service account (attached, or federation with impersonation) | `iam.serviceAccounts.signBlob` on that account (`roles/iam.serviceAccountTokenCreator`, which an attached account needs on itself) and `iamcredentials.googleapis.com` enabled; a refused `signBlob` fails `forbidden` | 43200 s      |

A `serviceAccount` answer with an `expiresAt` that comes sooner shortens the link (`limitedBy: "credential"`); an `identity` link is never shortened. User credentials from `gcloud auth application-default login`, and workload identity federation without service account impersonation, cannot sign: `share` fails `unsupported`. Use a service account key or an identity that names a service account.

Set `expiresAt` on a temporary `key`. The `s3` store then asks the source again once it lapses. After an `accountKey`, `sas` or `serviceAccount` answer expires, open the store again.

Any answer may carry `operations`, such as `["get", "has"]` for a read-only key. `describe()` then reports the rest as `denied` before a call is made. It informs the app and enforces nothing; the bucket's own policy does that.

On `s3`, `az` and `gs` a request that sends and receives no bytes for 30 s fails `unavailable` with `details.timeoutMs`; a slow transfer that keeps moving bytes is not cut off. Change the limit with `openBlobStore(uri, { idleTimeoutMs })` or `new StoreRegistry({ idleTimeoutMs })`, and pass `{ signal }` to any call to cancel it or bound its whole time. An aborted upload leaves nothing under the key: `s3` aborts its multipart upload, `gs` cancels its resumable session and `az` commits no block list.

## Resumable uploads

`putFile` with `onResumeToken` or `resume` keeps its parts between calls ([the flow](../SKILL.md#carry-a-large-upload-on-after-a-crash)).

- `s3` (AWS S3 and R2): a multipart upload; parts are at least 5 MiB and at most 10,000, checked by SHA-256 checksum (the part's MD5 ETag on R2). `abandonUpload` aborts the upload and resolves `true`. Add a bucket lifecycle rule `AbortIncompleteMultipartUpload` so forgotten uploads are cleared.
- `az`: parts are uncommitted blocks, with the part's SHA-256 in the block id. `abandonUpload` resolves `false`: Azure drops uncommitted blocks after a week, and `describe()` reports `removesParts: false`.
- `gs`: parts are temporary objects `<prefix>.parts/<hash>/<id>/<n>` joined by compose, so an upload has at most 32 parts and the part size grows to fit. Listings skip them; `abandonUpload` deletes them and resolves `true`. The token holds no session URI, since that is a credential.

## Vercel Blob limits and what it cannot do

`vercel-blob` offers `put`, `get`, `has`, `stat`, `list`, `remove` and `removeIf`, streaming both ways in flat memory: one request up to 100 MiB, 8 MiB multipart parts above that, and nothing shows under the key unless the whole upload succeeded. It is registered by the main entry only, not the core (Workers) entry.

- No `share` and no `uploadLink` (`describe()` reports them `unsupported`). Stream the blob through your own route, or use `s3`.
- Files with names (`openFiles`, the `grovestore` file commands) need a private store; on a public one they fail `unsupported`. Do not split a `sweep` with `from` or `after`: each part lists the store from its start.
- `list({ after })` does not resume. The `fetch` and `idleTimeoutMs` options do not apply: the SDK uses the global fetch and retries up to 10 times (`VERCEL_BLOB_RETRIES` sets the count). `put({ refresh: true })` re-uploads the bytes.
- Limits: a blob up to 5 TB, a pathname up to 950 characters, list pages of up to 1000. Vercel's CDN may serve an overwritten or deleted blob for up to 60 seconds.
- A public store serves `https://<store id>.public.blob.vercel-storage.com/<pathname>` to anyone, and the hash pathname is guessable from the content. Prefer a private store for anything not meant to be public; private blobs need the token.
- Errors: a refused token, missing store or no credential is `unauthenticated`; a suspended store, a disallowed OIDC environment or a 403 read with an accepted token is `forbidden` (a 403 read costs one `head` call to tell a refused token apart); a missing blob is `not_found`; network, rate limit and 5xx are `unavailable`. `details` names `store` and `operation`, never the token.

## Reuse one setup for many stores

`openBlobStore` builds its adapters each time. An app that opens several stores registers its sources once:

```ts
import { pathToFileURL } from "node:url";
import { StoreRegistry } from "@clockgrove/grovestore";

const registry = new StoreRegistry().registerCredentialSource({
  name: "environment",
  resolve: async () => undefined, // your source here
});
const cache = await registry.open(pathToFileURL("cache").href);
console.log((await cache.describe()).auth); // local
```

Open a store once at startup and reuse it, rather than once per request.

## Notifications

Each provider can announce a write or removal in a bucket. See [React when files change](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md#react-when-files-change) for the setup on S3, R2, Google Cloud and Azure and for `readStoreEvents` and `receiveStoreEvents`.

## Check a new setup

Put a small blob, `get` it back, then call `describe()` and read `identity`: it names who the store acts as, which settles most "wrong account" questions. On a store that has `remove`, remove the test blob.
