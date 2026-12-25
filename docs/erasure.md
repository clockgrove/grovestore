# Erase a file for good

Follow this page when your app must delete a person's file and then know that no readable copy is left, or know which copies the store cannot promise to remove.

`files.erase(id, { keepWrittenWithinMs })` removes the entry and its marker. It deletes the blob only when no other entry uses the hash and the blob was not written within `keepWrittenWithinMs` (default 86 400 000 ms, one day). It returns `{ removed, fileDeleted }`. See [Erase a file](concepts.md#erase-a-file).

Other things can keep bytes readable after an `erase`:

- A second entry, or your own record, that uses the same hash ([step 2](#steps)).
- A fresh file that `erase` kept on purpose ([step 5](#steps)).
- An upload link signed before the erase ([step 6](#steps)).
- Old versions, soft-deleted copies and locks in the bucket ([provider settings](#provider-settings)).
- A CDN, a browser cache, or a person who already read the file ([step 8](#steps)).

[The table](#what-each-store-can-promise) says which of these each store can close.

## Steps

1. **Check the bucket settings.** On `s3`, `describe().versioning` is `on`, `off` or `unknown`. `on` means a delete leaves earlier versions (see [versioned buckets](#versioned-buckets)). `off` is also what a bucket whose versioning is suspended reports, and such a bucket still holds the versions written while versioning was on: if versioning was ever turned on, delete those versions the same way. Soft delete and locks are not reported: read them in the provider's console (see [soft delete](#soft-delete) and [locks and retention](#locks-and-retention)). Check: you can say which of the three is on for the bucket.
2. **Find everything that uses the hash.** `files.withHash(hash)` lists the entries that use it. A blob stored with plain `store.put` and named by your own records has no entry, so check those records too. To erase for everyone, erase every entry and drop your own records. Check: `withHash` yields nothing once you have erased them all.
3. **Stop writes of the same bytes, or choose `keepWrittenWithinMs`.** A `put` of the same bytes in flight may have stored the blob but not yet its marker, and a delete in that gap loses its file. Use `keepWrittenWithinMs: 0` only when no write of the same bytes can be in flight, for example when your app holds its own lock around the `put` and the `erase` of that content. A `put` whose blob write and marker write are further apart than `keepWrittenWithinMs` is outside the guarantee.
4. **Erase each entry.** Call `files.erase(id, { keepWrittenWithinMs })` for each. Check: the last call returns `fileDeleted: true`.
5. **Finish a kept file.** When `fileDeleted` is `false` and nothing uses the hash, the blob was written too recently. Calling `erase` again does nothing, because the entry is already gone. Wait until `keepWrittenWithinMs` has passed, check that `withHash` yields nothing and your records do not use the hash, then call `store.removeIf(hash, { notWrittenAfter: Date.now() - keepWrittenWithinMs })`. `notWrittenAfter` is in epoch milliseconds. The result is `{ status: "removed" }` or `{ status: "kept", reason }` with `reason` `missing`, `newer` or `changed`. A `files.sweep({ delete: true })` also finishes it (see [Expiry and sweeping](concepts.md#expiry-and-sweeping)). Check: `store.has(hash)` is `false`.
6. **Close the upload links.** A link from `store.uploadLink` (`s3` only) is signed locally and cannot be revoked from GroveStore. After the erase the key is free, so a link signed earlier can store the same bytes again until it expires. Keep the latest expiry of every upload link you signed for the hash, or assume the longest, 7 days (604800 s). After it passes, check `store.has(hash)` and remove the blob again. To stop links sooner, deactivate or rotate the access key that signed them (see [upload links](#upload-links-signed-before-the-erase)).
7. **Check the reads fail.** `store.has(hash)` is `false`, `store.get(hash)` and `files.get(id)` fail with `not_found`, and a share link signed earlier is refused, because a signed URL reads the object when it is requested: 404, or 403 on AWS S3 when the key that signed it may not list the bucket ([GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)).
8. **Look outside the store.** A CDN in front of the bucket may still serve the blob: purge it (see [Serve blobs through a CDN](recipes.md#serve-blobs-through-a-cdn)). With `cacheControl=immutable` the blob carries `Cache-Control: public, max-age=31536000, immutable`, so a cache may keep it for a year. A browser cache, and a person who already read the file, hold copies that GroveStore cannot reach. Check the bucket for old versions and soft-deleted copies.

## A plain bucket

This program stores a named file in an `s3` store, shares it, erases it at once and then reads it every way. Run it with the `R2_*` variables set, as in [Move from a folder to a bucket](../README.md#move-from-a-folder-to-a-bucket).

```ts
import { isStoreError, openBlobStore, openFiles } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    return id && secret ? { kind: "key", id, secret } : undefined;
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [fromEnvironment] },
);
const files = openFiles(store);

const entry = await files.put("a person's file", { name: "people/ana/file.txt" });
const link = await store.share(entry.hash, { expiresInS: 3600 });

const result = await files.erase(entry.id, { keepWrittenWithinMs: 0 });
console.log(result.fileDeleted); // true
console.log(await store.has(entry.hash)); // false
try {
  await files.get(entry.id);
} catch (error) {
  if (isStoreError(error)) console.log(error.kind); // not_found
}
console.log((await fetch(link.url)).status); // 404
```

## Shared bytes

Two entries with the same bytes share one blob. Erasing one entry leaves the blob for the other.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);

const first = await files.put("same bytes", { name: "ana/a.txt" });
await files.put("same bytes", { name: "ben/a.txt" });

const one = await files.erase(first.id, { keepWrittenWithinMs: 0 });
console.log(one.fileDeleted); // false
console.log((await Array.fromAsync(files.withHash(first.hash))).length); // 1

for (const ref of await Array.fromAsync(files.withHash(first.hash))) {
  await files.erase(ref.id, { keepWrittenWithinMs: 0 });
}
console.log(await store.has(first.hash)); // false
```

## A fresh file

The default `erase` keeps a file written in the last day. This program finishes the job later with `removeIf`. It uses a 50 ms window so the wait is short.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);
const keepWrittenWithinMs = 50;

const entry = await files.put("fresh", { name: "ana/new.txt" });
const result = await files.erase(entry.id, { keepWrittenWithinMs });
console.log(result.fileDeleted); // false

await new Promise((resolve) => setTimeout(resolve, keepWrittenWithinMs + 10));

const users = await Array.fromAsync(files.withHash(entry.hash));
if (users.length === 0 && store.removeIf) {
  const removal = await store.removeIf(entry.hash, {
    notWrittenAfter: Date.now() - keepWrittenWithinMs,
  });
  console.log(removal.status); // removed
}
console.log(await store.has(entry.hash)); // false
```

## Upload links signed before the erase

On an `s3` store, a link signed before the erase can store the bytes again, because the erase frees the key. This program shows it, then removes the blob a second time, as step 6 says to do after the last link has expired.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    return id && secret ? { kind: "key", id, secret } : undefined;
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [fromEnvironment] },
);
const files = openFiles(store);
if (!store.uploadLink) throw new Error(`${store.uri} has no upload links`);

const bytes = new TextEncoder().encode("a person's file");
const entry = await files.put(bytes, { name: "people/ana/file.txt" });
const link = await store.uploadLink(entry.hash, { size: bytes.byteLength, expiresInS: 600 });

await files.erase(entry.id, { keepWrittenWithinMs: 0 });
console.log(await store.has(entry.hash)); // false

const response = await fetch(link.url, { method: link.method, headers: link.headers, body: bytes });
console.log(response.status); // 200
console.log(await store.has(entry.hash)); // true

// After the link's expiry, with nothing using the hash:
await store.remove(entry.hash);
console.log(await store.has(entry.hash)); // false
```

## What each store can promise

Each cell is one of: guaranteed, needs a bucket setting, cannot be guaranteed, or n/a (the store has no such feature). "Plain erase" is a bucket with no versioning, soft delete, lock or retention.

| Store                  | Plain erase (hash, id, share link) | Old versions           | Soft delete            | Object lock or retention | Unused upload link   | Share links given out | Shared bytes | Fresh file, put in flight |
| ---------------------- | ---------------------------------- | ---------------------- | ---------------------- | ------------------------ | -------------------- | --------------------- | ------------ | ------------------------- |
| `memory`               | guaranteed                         | n/a                    | n/a                    | n/a                      | n/a                  | n/a                   | guaranteed   | guaranteed                |
| `file`                 | guaranteed                         | n/a                    | n/a                    | n/a                      | n/a                  | n/a                   | guaranteed   | guaranteed                |
| S3                     | guaranteed                         | needs a bucket setting | n/a                    | cannot be guaranteed     | cannot be guaranteed | guaranteed            | guaranteed   | guaranteed                |
| R2 over S3             | guaranteed                         | n/a                    | n/a                    | cannot be guaranteed     | cannot be guaranteed | guaranteed            | guaranteed   | guaranteed                |
| Workers binding (`r2`) | guaranteed (hash, id)              | n/a                    | n/a                    | cannot be guaranteed     | n/a                  | n/a                   | guaranteed   | guaranteed                |
| Vercel Blob (private)  | guaranteed (hash, id)              | n/a                    | n/a                    | n/a                      | n/a                  | n/a                   | guaranteed   | guaranteed                |
| Azure                  | guaranteed                         | needs a bucket setting | needs a bucket setting | cannot be guaranteed     | n/a                  | guaranteed            | guaranteed   | guaranteed                |
| Google Cloud Storage   | guaranteed                         | needs a bucket setting | needs a bucket setting | cannot be guaranteed     | n/a                  | guaranteed            | guaranteed   | guaranteed                |

A `file` store keeps what the operating system keeps: backups, snapshots and disk recovery are outside GroveStore. A share link is refused once the blob is gone. GroveStore cannot purge a CDN, a browser cache or a reader's copy ([step 8](#steps)). A public Vercel Blob store has no records, so `openFiles` fails `unsupported` there: erase by hash with `store.remove` or `store.removeIf`, and the shared-bytes and fresh-file steps are yours to keep. Its CDN can serve a removed file for up to 60 seconds. An unused upload link on S3 or R2 is closed only by the wait in step 6 or by rotating the key that signed it.

What the tests prove, and where they have run:

| Guarantee                                                  | Real service    | Local stand-in                                                                                          |
| ---------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| Plain erase (hash, id, share link)                         | R2, Vercel Blob | `memory`, `file`, S3, R2 over S3, Workers binding (Miniflare), Azure, Google Cloud Storage, Vercel Blob |
| Shared bytes                                               | Vercel Blob     | `memory`, `file`, S3, R2 over S3, Workers binding (Miniflare), Azure, Google Cloud Storage, Vercel Blob |
| Fresh file and a put in flight                             | none            | `memory`, `file`, S3, R2 over S3, Workers binding (Miniflare), Azure, Google Cloud Storage, Vercel Blob |
| Unused upload link stores the bytes again until it expires | none            | S3                                                                                                      |

- The local tests are in `test/erasure.integration.test.ts` and run daily and before each release.
- The same plain-erase check is in the live files for each service (`test/blob-store-r2.integration.test.ts`, `test/blob-store-aws.integration.test.ts`, `test/blob-store-azure.integration.test.ts`, `test/blob-store-gcs.integration.test.ts`, `test/blob-store-vercel-live.integration.test.ts`). They skip where no credentials are set and run in the release suite. So far only R2 and Vercel Blob have run them against the real service; AWS S3, Azure and Google Cloud Storage have run only against stand-ins.
- Unproven: old versions, soft delete, object lock and retention, and CDN and browser copies. No test runs them; they are described from the providers' documentation.

## Provider settings

### Versioned buckets

On a versioned bucket a delete adds a delete marker and leaves the earlier versions restorable. `refresh` adds a version too (see [`put`](reference.md#blobstore)).

- **S3.** [Versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html) keeps noncurrent versions after `erase`. [Delete each version by its version id](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html), or add a [lifecycle rule that expires noncurrent versions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-configuration-examples.html). GroveStore cannot delete a version. [Suspending versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/VersionSuspendedBehavior.html) keeps the versions already written, and `describe().versioning` then reports `off`.
- **R2.** R2 has [no object versioning in its S3 API](https://developers.cloudflare.com/r2/api/s3/api/), and `describe().versioning` is `off`.
- **Azure.** [Blob versioning](https://learn.microsoft.com/en-us/azure/storage/blobs/versioning-overview) keeps previous versions. Delete them, or use a [lifecycle rule](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-overview).
- **Google Cloud Storage.** [Object versioning](https://cloud.google.com/storage/docs/object-versioning) keeps noncurrent versions. [Delete them by generation](https://cloud.google.com/storage/docs/using-versioned-objects), or use a [lifecycle rule](https://cloud.google.com/storage/docs/lifecycle).

### Soft delete

S3 and R2 have no soft delete: on S3 only [versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html) keeps a deleted object, and R2's [S3 API](https://developers.cloudflare.com/r2/api/s3/api/) has neither.

- **Azure.** [Blob soft delete](https://learn.microsoft.com/en-us/azure/storage/blobs/soft-delete-blob-overview) is on by default for storage accounts created in the Azure portal, with a default retention of 7 days. A soft-deleted blob can be restored until the retention ends. [Turn it off or shorten it](https://learn.microsoft.com/en-us/azure/storage/blobs/soft-delete-blob-manage) before you erase. GroveStore cannot purge a soft-deleted blob.
- **Google Cloud Storage.** [Soft delete](https://cloud.google.com/storage/docs/soft-delete) is on by default for new buckets, with 7 days of retention. Set the bucket's soft delete retention to 0 to make deletes final.

### Locks and retention

These forbid deleting the data until they end: an `erase` fails, or on a versioned bucket adds a delete marker while the locked version stays. GroveStore cannot override them.

- **S3.** [Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html) retention modes and legal holds.
- **R2.** [Bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/).
- **Azure.** [Immutability policies and legal holds](https://learn.microsoft.com/en-us/azure/storage/blobs/immutable-storage-overview).
- **Google Cloud Storage.** A [bucket retention policy](https://cloud.google.com/storage/docs/bucket-lock), an [object retention lock](https://cloud.google.com/storage/docs/object-lock) and [holds](https://cloud.google.com/storage/docs/object-holds).

### Upload links signed before the erase

Only `s3` stores sign upload links. A link is a presigned URL and stops working when its credentials end ([S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html), [R2](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)). To close links sooner than their expiry, deactivate or rotate the access key that signed them in the provider's console. Other stores have no upload link (see [Upload links](concepts.md#upload-links)).

### Share links and CDN copies

A signed read URL is refused after the delete on `s3`, `az` and `gs` (404, or 403 on AWS S3 when the signing key may not list the bucket, as [GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html) says). To void links at once, rotate or deactivate the key that signed them ([Azure](https://learn.microsoft.com/en-us/azure/storage/common/storage-sas-overview), [Google Cloud Storage](https://cloud.google.com/storage/docs/access-control/signed-urls)). A CDN copy is cleared by a purge ([Cloudflare](https://developers.cloudflare.com/cache/how-to/purge-cache/)). The Workers binding's own calls are in the [Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/). See [Share a blob](concepts.md#share-a-blob) and [the adapters](adapters.md).
