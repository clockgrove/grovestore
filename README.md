# GroveStore

[![npm](https://img.shields.io/npm/v/@clockgrove/grovestore)](https://www.npmjs.com/package/@clockgrove/grovestore)
[![CI](https://github.com/clockgrove/grovestore/actions/workflows/ci.yml/badge.svg)](https://github.com/clockgrove/grovestore/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/grovestore)](https://www.npmjs.com/package/@clockgrove/grovestore)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Content-addressed file storage for Node.js. GroveStore keeps bytes under their SHA-256 hash in a local folder or an S3 or Cloudflare R2 bucket, reads them from any HTTPS host, and checks every read against its hash.

It is for Node apps and tools that store media, uploads or other large files and want the same code against a folder in development and a bucket in production.

```ts
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(new URL("media/", import.meta.url).href);
const hash = await store.put(new TextEncoder().encode("hello"));
console.log(hash); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
console.log(new TextDecoder().decode(await store.get(hash))); // hello
```

Open `s3://my-bucket/media` instead and the same calls go to a bucket.

## Why GroveStore

- **One API, three backends.** `file://` (a folder), `https://` (read only) and `s3://` (AWS S3 or Cloudflare R2). Add your own scheme with an adapter.
- **Every read is verified.** `get` and `getFile` never return bytes that differ from the hash. A stream errors `hash_mismatch` at its end instead of ending cleanly.
- **Large files stream.** `getFile` and `getStream` work on every store, and `putFile` and `putStream` on every store that takes writes. `file` and `s3` keep memory flat however large the blob, and so do `https` reads.
- **Typed errors.** Every failure is a `StoreError` with one of ten `kind`s, so you branch on `not_found` or `forbidden`, not on message text.
- **Secrets stay out of your code.** A credential source hands the store its key when it needs one, and is asked again when the key expires.
- **No runtime dependencies.** The AWS SDK is an optional peer dependency, loaded only when an `s3` store opens.
- **Adapters you can prove.** `runStoreSuite` runs the conformance checks against any adapter, and `withStoreFaults` makes chosen calls fail so you can test your error handling.

## Install

Node 26 or later.

```sh
npm install @clockgrove/grovestore
```

For `s3://` stores, also install the AWS SDK at the exact version GroveStore is built against:

```sh
npm install --save-exact @aws-sdk/client-s3@3.1194.0 @aws-sdk/lib-storage@3.1194.0 @aws-sdk/s3-request-presigner@3.1194.0
```

Without it, opening an `s3` store fails `unsupported`, and the error message names this command.

## Quick start

Save this as `quickstart.mjs` in your project and run `node quickstart.mjs`. It stores a file in `./media` and reads it back to a new path.

```ts
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);

await writeFile("photo.txt", "a stand-in for a large photo");
const hash = await store.putFile("photo.txt");
console.log(hash); // 0a9a14692f2e9d3c4dfe3933686b116d24e672640284c4a4d5020d369025871a
console.log(await store.has(hash)); // true

await store.getFile(hash, "copy.txt");
console.log(await readFile("copy.txt", "utf8")); // a stand-in for a large photo
```

The blob now lives at `media/sha256/0a9a1469…871a`. Storing the same bytes again returns the same hash and writes nothing.

## Use a bucket

The same code against a Cloudflare R2 bucket. A credential source reads the key from the environment, so the key never appears in the URI or the code:

```ts
import { openBlobStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    // Nothing to give: pass, so the store fails `unauthenticated` instead of signing with nothing.
    if (!id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com&region=auto`,
  { credentialSources: [fromEnvironment] },
);

const hash = await store.put(new TextEncoder().encode("hello"));
console.log(hash); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
console.log(await store.has(hash)); // true
console.log(new TextDecoder().decode(await store.get(hash))); // hello
```

For AWS S3, drop `endpoint` and name the region: `s3://my-bucket/media?region=us-east-1`.

## Adapters

| Scheme     | Backend                  | Operations                                | Auth                      | Extra install                                                                 |
| ---------- | ------------------------ | ----------------------------------------- | ------------------------- | ----------------------------------------------------------------------------- |
| `file://`  | a local folder           | `put` `get` `has` `list` `remove`         | `local` (the OS user)     | none                                                                          |
| `https://` | any web host (read only) | `get` `has`                               | `none`, never sends one   | none                                                                          |
| `s3://`    | AWS S3 or Cloudflare R2  | `put` `get` `has` `list` `remove` `share` | `key` (credential source) | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage`, `@aws-sdk/s3-request-presigner` |

All three use the same layout, `<base>/sha256/<hash>`. So a bucket written through `s3://` and served at a public URL can be read through `https://`. URI forms and the exact behavior of each adapter: [docs/adapters.md](docs/adapters.md).

## Documentation

| Doc                                | What it covers                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [Concepts](docs/concepts.md)       | blobs and hashes, store URIs, integrity, streaming, `describe()`, errors and credential sources                     |
| [Recipes](docs/recipes.md)         | copy between stores, read through a cache, accept hashed uploads, read from a CDN, scoped keys, test error handling |
| [Adapters](docs/adapters.md)       | `file`, `https` and `s3` in detail; write your own adapter and prove it                                             |
| [API reference](docs/reference.md) | every export, method, option, type and error kind                                                                   |
| [Example app](examples/blob-store) | a command-line program that stores a file and reads it back                                                         |

## What runs where

GroveStore is a library in your process. It has no server and sends no telemetry.

- A `file` store touches only its folder.
- An `https` store sends requests to the URI's host and follows its redirects (to a CDN, say).
- An `s3` store sends requests only to its bucket endpoint. On AWS (no `endpoint`), `describe()` also calls AWS STS `GetCallerIdentity` to name the caller.

## Status

GroveStore 0.2.0 is 0.x: a minor release may change the API, a patch release does not. It runs on Node 26 or later on Linux, macOS and Windows. The built-in adapters are `file`, `https` (read only) and `s3`.

## License

MIT. See [LICENSE](LICENSE).
