---
name: grovestore
description: Store, read, stream, share, list and delete files by SHA-256 hash with @clockgrove/grovestore, one Node.js API over local folders, HTTPS hosts, AWS S3, Cloudflare R2, Azure Blob and Google Cloud Storage. Use this whenever code imports @clockgrove/grovestore or calls openBlobStore, and when a Node or TypeScript app needs content-addressed or deduplicated file storage, uploads that go to a folder in development and a bucket in production, verified downloads, presigned S3 or R2 links, or help with a StoreError such as unauthenticated, unsupported or hash_mismatch.
license: MIT
---

# GroveStore

`openBlobStore(uri)` returns a store. The URI picks the backend; the methods are the same on each. A blob's key is the SHA-256 of its bytes, and every read is checked against it.

GroveStore needs Node 26 or later and ESM. The installed type declarations (`node_modules/@clockgrove/grovestore/dist/index.d.ts`) are the authority on signatures for the version in use.

```sh
npm install @clockgrove/grovestore
```

```ts
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(process.env.STORE_URI ?? pathToFileURL("media").href);

await writeFile("photo.txt", "a stand-in for a large photo");
const hash = await store.putFile("photo.txt");
await store.getFile(hash, "copy.txt");

try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // not_found
}
```

Take the URI from configuration, as here, so the same code runs on a folder and a bucket. Build `file` URIs with `pathToFileURL(path).href`: joining strings breaks on Windows drives, spaces and relative paths.

## Design around the hash

- **Keep your own record.** The store holds bytes and nothing else: no file name, content type, owner or date. Save the returned hash with that metadata in the app's database.
- **An edit is a new hash.** Store the new bytes, then update the record. There is no overwrite.
- **Equal files share one blob.** Two records can point at the same hash, so deleting one record must not delete the blob while another needs it. See [Delete safely](#delete-safely).

## Pick a method

| You have                               | Use                                 | Memory         |
| -------------------------------------- | ----------------------------------- | -------------- |
| a file on disk                         | `putFile(path)`                     | flat           |
| small bytes in memory                  | `put(bytes)`                        | the whole blob |
| a stream, with its hash and size known | `putStream(hash, stream, { size })` | flat           |
| a stream whose hash you do not know    | write a temporary file, `putFile`   | flat           |
| a hash, and want a file                | `getFile(hash, path)`               | flat           |
| a hash, and want to pipe it            | `getStream(hash)`                   | flat           |
| a hash, and want small bytes           | `get(hash)`                         | the whole blob |

`az`, `gs`, `s3` and `file` stores take writes. An `https` store is read only.

Streams are web `ReadableStream`s. Convert at the edges with `Readable.toWeb` and `Readable.fromWeb` from `node:stream`.

`getStream` can only tell that bytes are wrong at the end, so it errors there instead of closing. Anything written from it is good only after a clean end. Move bytes with `pipeline` from `node:stream/promises`, which passes the error on and destroys the destination, rather than reading chunks and ignoring the failure.

## Check for optional methods

`list`, `listEntries`, `remove`, `removeIf` and `share` exist only on stores that offer them, so TypeScript marks them optional. Do not assert them with `!`; a different URI would then crash.

| Store               | `list`, `remove` and their guarded forms | `share` |
| ------------------- | ---------------------------------------- | ------- |
| `file`              | yes                                      | no      |
| `s3` (S3, R2)       | yes                                      | yes     |
| `az`, `gs`, `https` | no                                       | no      |

When an app must work on stores without `share`, stream the blob through its own route instead.

`share(hash, { expiresInS })` returns `{ url, expiresAt, expiresInS, limitedBy? }`. Anyone with the link can read the blob until it expires, so keep it out of logs. The longest life is 604800 seconds. Use the returned `expiresAt`: a temporary credential can shorten the link.

## Cloud stores

Read [references/cloud-stores.md](references/cloud-stores.md) before opening an `s3`, `az` or `gs` store. It has the URI forms, the SDK packages to install and the credential answers. Two things surprise people:

- GroveStore never picks up credentials by itself, not even `AWS_ACCESS_KEY_ID`. Pass a credential source, or opening fails `unauthenticated`.
- The vendor SDKs are optional peers. Without them opening fails `unsupported`, and `error.details.install` is the exact command to run.

Never put a secret in the store URI. URIs get logged and saved, and the adapters refuse one.

## Handle errors by kind

Every failure is a `StoreError`. Branch on `error.kind`, never on message text.

| Kind                | Usual cause and response                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `not_found`         | No such blob. Answer 404 or try another store.                                                                             |
| `hash_mismatch`     | The bytes are damaged or are not what the hash claims. Reject them. Do not skip the check.                                 |
| `invalid_input`     | A bug or bad user input: a hash that is not 64 lowercase hex, a wrong size, a bad URI.                                     |
| `unauthenticated`   | No credential source answered, or the store rejected the credential.                                                       |
| `expired`           | The credential lapsed. Get a new one and open the store again.                                                             |
| `credential_failed` | A source threw, or answered with a kind the store does not take. See `error.cause`.                                        |
| `forbidden`         | The credential may not do this. On `s3`, `details.mayBeAbsent` means the blob may just be missing and the key cannot list. |
| `unsupported`       | The store lacks the operation, or an SDK package is missing (`details.install`).                                           |
| `unknown_scheme`    | No adapter for the URI's scheme.                                                                                           |
| `unavailable`       | A network or service fault. Retrying later is reasonable.                                                                  |

A `putStream` body is read once. To retry, open a new stream.

`await store.describe()` reports who the store acts as and whether each operation is `allowed`, `denied`, `unsupported` or `unknown`. Use it to hide actions in a UI. `unknown` means nothing has shown it yet, not that it is refused.

## Delete safely

Check that no record still uses the hash, then call `remove`. For a cleanup job that sweeps unreferenced blobs, an upload can land between the listing and the delete. Use the guarded pair, which keeps a blob written after the cutoff:

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const kept = await store.put(new TextEncoder().encode("still referenced"));
await store.put(new TextEncoder().encode("orphan"));
const referenced = new Set([kept]); // from the app's database

const graceMs = 0; // in production, longer than the slowest upload: a day, say
const cutoff = Date.now() - graceMs;
if (!store.listEntries || !store.removeIf) throw new Error(`${store.uri} cannot be swept`);
for await (const { hash } of store.listEntries()) {
  if (referenced.has(hash)) continue;
  const result = await store.removeIf(hash, { notWrittenAfter: cutoff });
  console.log(result.status); // removed
}
console.log(await store.has(kept)); // true
```

Storing bytes the store already holds does not refresh their write time. If an app can reuse an old orphan, record the reference first and check it again just before `removeIf`.

## Test code that uses a store

Use a real `file` store in a temporary folder; it needs no mock and behaves like the others. To test failure paths, wrap the adapter with `withStoreFaults`, which makes chosen calls fail with a chosen kind:

```ts
import { pathToFileURL } from "node:url";
import { fileAdapter, isStoreError, openBlobStore, withStoreFaults } from "@clockgrove/grovestore";

const down = withStoreFaults(fileAdapter, ({ operation }) =>
  operation === "get" ? "unavailable" : undefined,
);
const store = await openBlobStore(pathToFileURL("media").href, { adapters: [down] });
const hash = await store.put(new TextEncoder().encode("hello"));
await store.get(hash).catch((error) => {
  console.log(isStoreError(error) && error.kind); // unavailable
});
```

## Go deeper

- Worked programs (copy between stores, read-through cache, hashed uploads, CDN reads): [recipes](https://github.com/clockgrove/grovestore/blob/main/docs/recipes.md)
- Every option and type: [API reference](https://github.com/clockgrove/grovestore/blob/main/docs/reference.md)
- A backend that is not built in: the `grovestore-adapter` skill
- Git LFS media in a store: the `grovestore-git-lfs` skill
