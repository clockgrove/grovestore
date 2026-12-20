# GroveStore

Content-addressed storage for any app. Keep media under its SHA-256 hash and read it back by that hash, from a local folder, an HTTPS base, or an S3 or Cloudflare R2 bucket, through one API.

- One API for the `file`, `https` and `s3` (S3 and R2) adapters, and your own.
- Every read is checked against its hash: `get` and `getFile` never return wrong bytes, and a stream errors `hash_mismatch` at its end.
- Errors are typed: a `StoreError` with a `kind`.
- Credentials are pluggable: credential sources keep secrets out of your code.
- Streams, files and bytes work with every adapter; `file` and `s3` stream natively, with flat memory for large media.

## Quick start

GroveStore is not on npm yet. In a checkout of this repository, `pnpm install` then `pnpm pack` writes `clockgrove-grovestore-0.0.0.tgz`, compiled JavaScript with type declarations. Copy it into your app's folder and install it:

```sh
npm install ./clockgrove-grovestore-0.0.0.tgz
```

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "blobs-"));
const store = await openBlobStore(pathToFileURL(root).href);

const hash = await store.put(new TextEncoder().encode("hello"));
console.log(hash); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
console.log(await store.has(hash)); // true
console.log(new TextDecoder().decode(await store.get(hash))); // hello
```

The same code against an R2 bucket. The S3 SDK is an optional peer dependency, loaded only when an `s3` store opens:

```sh
npm install --save-exact @aws-sdk/client-s3@3.1194.0 @aws-sdk/lib-storage@3.1194.0
```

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

## Adapters

| Scheme     | Backend                       | Operations                        | Auth                                | Optional peer SDK                            |
| ---------- | ----------------------------- | --------------------------------- | ----------------------------------- | -------------------------------------------- |
| `file://`  | a local folder                | `put` `get` `has` `list` `remove` | `local`                             | none                                         |
| `https://` | a web address (read only)     | `get` `has`                       | `none`, it never sends a credential | none                                         |
| `s3://`    | an S3 or Cloudflare R2 bucket | `put` `get` `has` `list` `remove` | `key`                               | `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` |

URI forms and per-adapter behavior: [docs/blob-store.md#uris-and-built-in-adapters](docs/blob-store.md#uris-and-built-in-adapters).

### Your own adapter

An adapter is a `StoreAdapter`: a `scheme` and an `open` that returns a `StoreBackend`. `describe`, `get` and `has` are required; `put`, `putStream`, `getStream`, `list`, `remove` and `share` are optional, and the store offers the operations the backend has. Register it with the `adapters` option. The store validates hashes and verifies every read and write for you ([details](docs/blob-store.md#writing-an-adapter)).

```ts
import { openBlobStore, runStoreSuite, StoreError } from "@clockgrove/grovestore";
import type { StoreAdapter } from "@clockgrove/grovestore";

const blobs = new Map<string, Uint8Array>();
const memoryAdapter: StoreAdapter = {
  scheme: "memory",
  open: () => ({
    describe: async () => ({ identity: "process", auth: "local" }),
    get: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", `No blob ${hash}`);
      return bytes;
    },
    has: async (hash) => blobs.has(hash),
    put: async (hash, bytes) => {
      blobs.set(hash, bytes);
    },
  }),
};

const store = await openBlobStore("memory://scratch", { adapters: [memoryAdapter] });
console.log(await store.put(new TextEncoder().encode("hello"))); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824

const report = await runStoreSuite({ adapter: memoryAdapter, uri: "memory://scratch" });
console.log(report.checks.filter((check) => check.status === "failed").length); // 0
```

`runStoreSuite` runs the conformance checks against an adapter without a test framework, and `withStoreFaults` makes chosen calls fail with a chosen error kind, so you can prove how your app handles each one: [docs/blob-store.md#proving-an-adapter](docs/blob-store.md#proving-an-adapter).

## Credential sources

A credential source is `{ name, resolve(request) }`. `request` has `scheme`, `uri`, `accepts` (the kinds the adapter can use) and `operations`. `resolve` answers `{ kind: "bearer" }`, `{ kind: "basic" }` or `{ kind: "key" }`, or `undefined` to pass. Sources are asked in the order you list them and the first answer wins. The R2 example above is a source of kind `key`. See [docs/blob-store.md#credential-sources](docs/blob-store.md#credential-sources).

## Streaming, integrity and describe()

- **Streaming:** `putStream`, `getStream`, `putFile` and `getFile` work with every adapter; `put` and `get` are for bytes in memory. `file` and `s3` stream natively and keep memory flat for large media. `https`, and an adapter without `putStream` or `getStream`, holds a whole blob in memory while the store streams it ([streaming](docs/blob-store.md#streaming)).
- **Integrity:** every read is hashed. On a difference, `get` and `getFile` fail `hash_mismatch` and return no bytes; `getStream` hands out every chunk but the last, then errors `hash_mismatch` at its end instead of ending cleanly, so treat a stream's bytes as good only once it ends ([integrity](docs/blob-store.md#integrity)).
- **describe():** reports the store's `uri`, `scheme`, `identity` and `auth`, the state of each operation (`allowed`, `denied`, `unsupported` or `unknown`) with how it was learned (`learnedBy`: `adapter`, `probe` or `credential`), and `versioning` when the adapter knows ([describe()](docs/blob-store.md#describe)).

## What runs where

GroveStore is a library in your process. There is no server and no telemetry. A `file` store touches only its folder. An `https` store sends requests to the URI's host, and follows its redirects, so a server that redirects sends the read on to the host it names (a CDN, say). An `s3` store sends requests only to its bucket endpoint; on AWS without an `endpoint`, `describe()` also asks AWS STS `GetCallerIdentity` for the caller. Nothing else leaves the machine.

## Platforms

Node 24 or later. Every change is tested on Node 26.15.0 on Linux; the release suite also runs on macOS and Windows. The packed tarball holds compiled JavaScript with type declarations, so it needs no TypeScript tooling. While the version is 0.x, a minor release may break the API ([versioning](docs/blob-store.md#versioning)).

## License

MIT. See [LICENSE](LICENSE).
