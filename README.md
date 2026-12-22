# GroveStore

[![npm](https://img.shields.io/npm/v/@clockgrove/grovestore)](https://www.npmjs.com/package/@clockgrove/grovestore)
[![CI](https://github.com/clockgrove/grovestore/actions/workflows/ci.yml/badge.svg)](https://github.com/clockgrove/grovestore/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@clockgrove/grovestore)](https://www.npmjs.com/package/@clockgrove/grovestore)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Use one API to store files in a local folder, Azure Blob Storage, Google Cloud Storage, Vercel Blob, AWS S3 or Cloudflare R2 and to read verified bytes from any of them or an HTTPS host.**

GroveStore keys every file by its SHA-256 hash. The same bytes are stored once, and every read is checked against the hash before your code sees it. One URI picks the backend, so the code that writes to a folder on your laptop writes to a bucket in production. Large files stream in flat memory, S3, R2, Azure and Google Cloud stores hand out time-limited share links, and every failure is a typed error you can branch on ([Stores](#stores)).

## Quick start

```sh
npm install @clockgrove/grovestore
```

Save this as `quickstart.mjs` and run `node quickstart.mjs`. It stores a string, a JSON document and a file in `./media` and reads each back in the form it needs.

```ts
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);

const note = await store.put("a stand-in for a note");
console.log(await store.blob(note).text()); // a stand-in for a note

const settings = await store.put(JSON.stringify({ theme: "dark" }));
console.log(await store.blob(settings).json()); // { theme: 'dark' }

await writeFile("photo.txt", "a stand-in for a large photo");
const hash = await store.putFile("photo.txt");
console.log(hash); // 0a9a14692f2e9d3c4dfe3933686b116d24e672640284c4a4d5020d369025871a
console.log(await store.has(hash)); // true

await store.blob(hash).file("copy.txt");
console.log(await readFile("copy.txt", "utf8")); // a stand-in for a large photo
```

The file now lives at `media/sha256/0a9a1469…871a`. Storing the same bytes again returns the same hash and keeps one copy.

## Stores

| URI                               | Backend                  | Operations                                             | Auth                            |
| --------------------------------- | ------------------------ | ------------------------------------------------------ | ------------------------------- |
| `file:///srv/media`               | a local folder           | `put` `get` `has` `list` `remove`                      | `local` (the OS user)           |
| `memory:`                         | the process's memory     | `put` `get` `has` `list` `remove`                      | `local` (the process)           |
| `https://cdn.example.com/media`   | any web host (read only) | `get` `has`                                            | `none`, never sends one         |
| `s3://my-bucket/media?region=…`   | AWS S3                   | `put` `get` `has` `list` `remove` `share` `uploadLink` | `key`, `profile`, `identity`    |
| `s3://my-bucket/media?endpoint=…` | Cloudflare R2            | `put` `get` `has` `list` `remove` `share` `uploadLink` | `key`, `profile`, `identity`    |
| `az://account/container/media`    | Azure Blob Storage       | `put` `get` `has` `list` `remove` `share`              | `accountKey`, `sas`, `identity` |
| `gs://my-bucket/media`            | Google Cloud Storage     | `put` `get` `has` `list` `remove` `share`              | `serviceAccount`, `identity`    |
| `vercel-blob://store_id/media`    | Vercel Blob              | `put` `get` `has` `list` `remove`                      | `bearer`, `identity`            |
| your scheme                       | your adapter             | what your adapter offers                               | what your adapter asks          |

Every store keeps a blob at `<base>/sha256/<hash>`. So a bucket written through `s3://` and served at a public URL reads back through `https://`. URI forms and each adapter's exact behavior: [docs/adapters.md](docs/adapters.md).

## What you can do

### Store and read files of any size

Every store has the same methods. Reads work on every store; writes work on every store that takes them.

| Method      | Takes or gives                                                                                   | Memory                                              |
| ----------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `put`       | a string, bytes, a `Blob` or a stream, returns its hash                                          | the whole blob, but a `Blob` and a stream stay flat |
| `blob`      | a hash, returns a handle to read it as `bytes()`, `text()`, `json()`, `stream()` or `file(path)` | as the read you pick                                |
| `readonly`  | nothing, returns a view of the store with no write methods                                       | none                                                |
| `get`       | a hash, returns a `Uint8Array`                                                                   | the whole blob                                      |
| `putFile`   | a file path, returns its hash                                                                    | flat on writable built-ins                          |
| `getFile`   | a hash and a target path                                                                         | flat on all built-ins                               |
| `putStream` | a hash, a web `ReadableStream` and its size                                                      | flat on writable built-ins                          |
| `getStream` | a hash, returns a web `ReadableStream`                                                           | flat on all built-ins                               |
| `has`       | a hash, returns `true` or `false`                                                                | none                                                |
| `stat`      | a hash, returns its size and write time                                                          | none                                                |

`put` takes a string (stored as UTF-8), a `Uint8Array`, an `ArrayBuffer`, a `Blob` or `File`, or a web `ReadableStream` of unknown size; a stream waits in a temporary file while it is hashed, and `maxSize` caps any source. `blob(hash).text()` and `.json()` fail `invalid_input` when the bytes are not UTF-8 text or JSON. Hand code that should only read `store.readonly()`: it has no `put`, `putFile`, `putStream`, `remove`, `share` or `uploadLink`, in its types or at run time. `get` and `getFile` never return bytes that differ from the hash; they fail `hash_mismatch` instead. `getFile` moves the file into place only after the hash checks out, so the target path is untouched on failure. A stream from `getStream` errors `hash_mismatch` at its end instead of ending cleanly. `putStream` checks the bytes against the hash and size you give it and stores nothing when they differ.

Every call takes a trailing `{ signal }`: pass `AbortSignal.timeout(ms)` for a deadline or an `AbortController`'s signal to cancel. An aborted call rejects with the signal's reason, which is not a `StoreError`, and leaves nothing behind. A request that moves no bytes for 30 seconds (`idleTimeoutMs`) fails `unavailable`. See [Cancellation and timeouts](docs/concepts.md#cancellation-and-timeouts).

### Move from a folder to a bucket

Install the AWS SDK packages in the ranges listed by `SDK_PACKAGES.s3.base`. These ranges let you take compatible SDK updates without waiting for a GroveStore release.

```sh
npm install @aws-sdk/client-s3@^3.1194.0 @aws-sdk/lib-storage@^3.1194.0 @aws-sdk/s3-request-presigner@^3.1194.0
```

Then open an `s3://` URI. This program stores a recording in a Cloudflare R2 bucket and shares it for an hour. Save it as `bucket.mts` and run `node bucket.mts` with `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` set:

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

const hash = await store.put("voice memo");
console.log(hash); // 200a56e016853d09bb96badb7debe15aba952be418774ff2d4520884876cf35e
console.log(await store.blob(hash).text()); // voice memo

if (store.share) {
  const link = await store.share(hash, { expiresInS: 3600 });
  console.log(link.expiresInS); // 3600
  console.log(link.url); // https://<...>
}
```

For AWS S3, drop `endpoint` and name the region: `s3://my-bucket/media?region=us-east-1`. Without the SDK installed, opening an `s3` store fails `unsupported`, and the error message names the install command.

### Share a file for a limited time

`share(hash, { expiresInS })` on an `s3`, `az` or `gs` store signs a link that anyone can open with a plain GET, from a browser or any HTTP client, until it expires. It needs no key on the reader's side. The longest link is 7 days (604800 s), and `describe()` reports it as `maxExpiresInS`. When the signing credential lapses sooner than you asked, the link is shortened to match and says so with `limitedBy: "credential"`. A hash the store does not hold fails `not_found`. On `az` the link is read-only (a SAS URL), and what signs it depends on the credential: an account key or an identity can, a SAS token cannot. A `gs` store signed through an `identity` credential makes links of at most 12 hours (43200 s) and never shortens them; a `gs` credential that cannot sign, such as user credentials from `gcloud auth application-default login`, fails `unsupported`. `share` also takes `contentType`, `fileName` and `disposition` (`"inline"` or `"attachment"`), which the link answers with as `Content-Type` and `Content-Disposition`. A browser shows a file inline from the bucket's origin, where HTML or SVG can run script, so serve untrusted uploads with `disposition: "attachment"` (the default whenever you give a `fileName`) and use `inline` only for content you trust, with a fixed safe type such as `image/png`. Details: [Share a blob](docs/concepts.md#share-a-blob) and [Azure Blob](docs/adapters.md#azure-list-remove-and-share).

### Let a browser upload straight to the bucket

`uploadLink(hash, { size, expiresInS })` on an `s3` store signs a link for one `PUT` of exactly `size` bytes under `hash`, so a browser sends the file to the bucket and the bytes never pass through your server. The link signs a no-overwrite header and the SHA-256, and the bucket refuses other sizes. What the service enforces differs per service, so the app confirms the bytes with a verified read before it uses them. `az` and `gs` offer no `uploadLink`: `describe()` reports `upload` as `unsupported`. Details and a runnable recipe: [Let a browser upload a blob](docs/recipes.md#let-a-browser-upload-a-blob) and [Upload links](docs/concepts.md#upload-links).

### Serve files over HTTP

`serveStore(files, { authorize })` gives a Next.js route, a Hono or Express app or a Cloudflare Worker a handler for download, upload, list and remove. Every call is refused until your `authorize` function allows it, a change from another origin is refused and a download is an attachment. Runnable programs for each host: [Serve files over HTTP](docs/recipes.md#serve-files-over-http).

### Limit what is stored and shared

`withRules(store, rules)` sets an app's limits once, for size, type, names and links, and every call through the result follows them. A refusal is a `RuleError` with a `rule` and nothing is stored. Direct browser uploads through `serveStore` follow the same rules. Details: [Rules](docs/reference.md#rules) and [Limit what a store takes](docs/recipes.md#limit-what-a-store-takes).

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRuleError, openBlobStore, withRules } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = withRules(await openBlobStore(pathToFileURL(dir).href), {
  maxSize: 10,
  types: ["image/*"],
});
try {
  await store.put(new TextEncoder().encode("far too long for this store"));
} catch (error) {
  if (isRuleError(error)) console.log(error.rule); // size
}
```

### Upload and show files from a browser

`@clockgrove/grovestore/browser` is a client for that handler: it hashes a file in a Web Worker, skips bytes the server already holds (with `reuseStored`), reports upload progress, can be cancelled, and checks every download against its hash. `/react`, `/vue` and `/svelte` add a hook, a composable and stores over it. Runnable programs: [Upload and show files from a browser](docs/recipes.md#upload-and-show-files-from-a-browser).

### Keep secrets out of your code

GroveStore asks your credential sources in order. The bucket example above supplies a key. To use a signed-in AWS profile, return `{ kind: "profile", profile: "development" }` from your source. For the platform identity on S3, Azure, Google Cloud or Vercel Blob, return `{ kind: "identity" }`. The vendor SDK resolves and renews the credential. See [Profiles and platform identities](docs/concepts.md#profiles-and-platform-identities) for the extra SDK package to install.

### List and remove

`list` and `remove` exist on stores that offer them (`file`, `memory`, `s3`, `az` and `gs`). Check for the method before you call it:

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const hash = await store.put("draft 1");

if (store.list && store.remove) {
  for await (const listed of store.list()) console.log(listed === hash); // true
  console.log(await store.remove(hash)); // true
  console.log(await store.has(hash)); // false
}
```

### Store files with names

Give a saved file a name, content type, metadata and expiry with `openFiles`. Saving a name again adds an entry; reading by name returns every save, newest first. It works on every built-in store that can write, except a public `vercel-blob` store.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
const saved = await files.put("# Summary", { name: "reports/summary.md" });
console.log((await files.get(saved.id)).name); // reports/summary.md
```

`files.erase(id)` keeps a file written in the last day unless told otherwise; `files.erase(id, { keepWrittenWithinMs: 0 })` erases at once. To remove every readable copy, see [Erase a file for good](docs/erasure.md).

Costs, limits and sweeping: [Files with names](docs/concepts.md#files-with-names).

To move, check or remove many blobs in one call, use `putFiles`, `getFiles`, `hasMany` and `removeMany`: they run several calls at once, take any iterable or async iterable (so `hasMany` and `removeMany` take `store.list()` straight in) and keep memory flat. See [Bulk calls](docs/reference.md#bulk-calls).

To bring one store up to date with another, use `syncStores(source, target)`: it copies the blobs and named files the target lacks, `mirror: true` removes what the source lacks, and `dryRun: true` returns the plan only. See [Keeping two stores in step](docs/reference.md#keeping-two-stores-in-step).

### Keep Git LFS media in your own store

The package's `grovestore` command makes any store the home of a Git repository's LFS media, such as a bucket or a shared folder. `grovestore lfs setup <store-uri>` turns it on for one clone, and `git push` and `git lfs pull` then work as before. See [Git LFS](docs/git-lfs.md).

### Work on a store from a shell

`grovestore put`, `get`, `ls`, `find`, `stat`, `cp`, `mv`, `rm`, `share`, `sync`, `import` and `sweep` work on a store's named files from the command line, with tab-separated or JSON Lines output, streaming through standard input and output, and a removal that only shows what it would do until you pass `--yes`. `grovestore mcp <store-uri>` serves the agent tools below over MCP. See [Command line](docs/command-line.md).

### Give an agent a store

Three entry points hand an agent SDK ready-made tools over an open store: `@clockgrove/grovestore/ai-sdk`, `@clockgrove/grovestore/openai-agents` and `@clockgrove/grovestore/claude-agent-sdk`. Reading is on by default; putting, sharing and removing are off until you turn them on, and each can wait for your approval. Stored content is untrusted input to a model: a blob can hold text that reads like instructions. `grovestore mcp <store-uri>` serves the same tools to any MCP client. See [Agent tools](docs/reference.md#agent-tools), the [recipe](docs/recipes.md#give-an-agent-a-store) and [Command line](docs/command-line.md#serve-a-store-to-an-agent-over-mcp).

### Give read-only code a read-only store

`store.readonly()` returns a view with no write methods, so a part of your app that serves reads cannot write or remove, and `describe()` says `readonly: true`:

```ts
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const hash = await store.put(JSON.stringify({ theme: "dark" }));

const reader = store.readonly();
console.log(await reader.blob(hash).json()); // { theme: 'dark' }
console.log("put" in reader); // false
console.log((await reader.describe()).readonly); // true
```

### Know what the caller may do

`describe()` reports who the store acts as and whether each operation is `allowed`, `denied`, `unsupported` or `unknown`, so an app can hide an upload button the caller cannot use. The store updates the report from what each call shows. See [describe()](docs/concepts.md#describe-what-this-store-lets-you-do).

### Handle failures by kind

Every failure, except an abort you asked for, is a `StoreError` with one of ten `kind`s, such as `not_found`, `forbidden` or `hash_mismatch`. Branch on the kind, not on message text:

```ts
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // not_found
}
```

### React when files change

`readStoreEvents` turns an S3, R2, Google Cloud or Azure bucket notification into one event shape: a blob or a named file was stored or removed. `receiveStoreEvents` does the same for a webhook after checking its signature. See [React when files change](docs/recipes.md#react-when-files-change).

### Add your own backend and prove it

An adapter is a scheme and an `open` function that returns a few methods. The store adds hash checks, streaming, typed errors and `describe()` around it, so every adapter behaves the same. `runStoreSuite` runs the conformance checks against any adapter without a test framework, and `withStoreFaults` makes chosen calls fail so you can test your error handling. See [Write your own adapter](docs/adapters.md#write-your-own-adapter), [Prove an adapter](docs/adapters.md#prove-an-adapter) and [Test your error handling](docs/recipes.md#test-your-error-handling).

## What runs where

GroveStore is a library in your process. It has no server and sends no telemetry.

- A `file` store touches only its folder.
- An `https` store sends requests to the URI's host and follows its `https` redirects (to a CDN, say) and refuses any other scheme. Blocking internal addresses stays your job ([details](docs/adapters.md#reading-from-a-host-you-do-not-fully-trust)).
- An `s3` store sends object requests to its bucket endpoint. On AWS (no `endpoint`), `describe()` also calls AWS STS `GetCallerIdentity` to name the caller. A share link or an upload link is signed locally.
- An `az` store sends blob requests to the container at `https://<account>.blob.core.windows.net`. A share link is signed locally with an account key; with an identity, the store first requests a user delegation key from the account.
- A `gs` store sends object requests to the named bucket through the Google Cloud Storage API. A share link from a `serviceAccount` credential is signed locally; one from an `identity` credential sends one extra request to `iamcredentials.googleapis.com` to sign it.
- A `vercel-blob` store sends Blob API requests to `vercel.com/api/blob` and reads from `<store id>.<access>.blob.vercel-storage.com`.

In Cloudflare Workers and other runtimes with no file system, the [core entry](docs/reference.md#runtimes-without-a-file-system) loads no file modules and opens no folder. An `r2` store uses the Worker's R2 binding and sends no request outside Cloudflare.

For authentication, cloud SDKs may contact identity services to obtain or refresh credentials. With a [profile or platform identity](docs/concepts.md#profiles-and-platform-identities), they can also read local settings and environment variables.

## Requirements

- Node 24 or later, on Linux, macOS or Windows. The table below lists every runtime and its status.
- No runtime dependencies. The AWS, Azure, Google Cloud and Vercel Blob SDKs are optional peer dependencies. Each loads only when its adapter opens a store. The agent tools take the SDK you use as an optional peer too: see [Agent tools](docs/reference.md#agent-tools).
- ESM only, with its own type declarations.
- Cloudflare Workers with the `nodejs_compat` compatibility flag, and other runtimes with no file system: import `@clockgrove/grovestore` (Wrangler resolves its `workerd` condition) or `@clockgrove/grovestore/core`. The core registers `https`, `memory`, `s3` and the adapters you pass, such as `createR2Adapter(env.BUCKET)` for an R2 binding with no S3 keys ([a Worker that stores and serves a file](docs/adapters.md#r2-an-r2-binding-in-a-worker)); `putFile` and `getFile` fail `unsupported`, and so does a stream given to `put`, which needs a file system to wait in; pass bytes or a `Blob`, or `putStream` when the hash and size are known. See [Runtimes without a file system](docs/reference.md#runtimes-without-a-file-system).

Of the maintained Node lines (22, 24 and 26), 24 is the oldest on which the whole test suite passes, so `engines` names `node >=24`.

| Runtime    | Status        | Notes                                                                                                                                                                                                       |
| ---------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node 26    | Tested        | CI runs the whole suite on it with `corepack pnpm test`.                                                                                                                                                    |
| Node 24    | Tested        | CI runs the whole suite on it with `corepack pnpm test`.                                                                                                                                                    |
| Node 22    | Not supported | An `s3` `getStream` aborted mid-body raises an uncaught `ERR_INVALID_STATE` error.                                                                                                                          |
| Deno 2.9   | Tested        | The core API, `file` and `s3` stores, by `corepack pnpm test:deno`. Untested for `https`, `az`, `gs` and the `grovestore` command.                                                                          |
| Bun 1.5    | Tested        | The same coverage, by `corepack pnpm test:bun`, except the install message for a missing `s3` credential-source peer: that test needs `module.registerHooks`, which Bun lacks. Untested for the same parts. |
| AWS Lambda | Untested      | A managed Node runtime older than 24 is not supported (see the Node lines). A Node 24 runtime or a container image with Node 24 has not been tried.                                                         |
| Browsers   | Tested        | The `browser`, `react`, `vue` and `svelte` entry points, in headless Firefox by `test/browser.test.ts`. The main entry does not run in a browser.                                                           |
| Workers    | Tested        | Cloudflare Workers with `nodejs_compat`: the core entry, the `r2` binding and `serveStore`, in Miniflare. Other edge runtimes are untested.                                                                 |

## Documentation

| Doc                                  | What it covers                                                                                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Concepts](docs/concepts.md)         | blobs and hashes, store URIs, integrity, combining stores (fallback, cache, tiered), streaming, sharing, files with names, `describe()`, errors and credential sources      |
| [Recipes](docs/recipes.md)           | copy between stores, fall back to a copy, read through a cache, keep large blobs in another store, accept hashed uploads, read from a CDN, scoped keys, test error handling |
| [App database](docs/app-database.md) | a name for the latest blob, reference counts, erasing a person's files, search chunks and imports, kept in SQLite beside the blobs                                          |
| [Adapters](docs/adapters.md)         | every built-in adapter in detail; write your own adapter and prove it                                                                                                       |
| [Erasure](docs/erasure.md)           | removing every readable copy of a file: versions, soft delete, locks, links and shared bytes, store by store                                                                |
| [Command line](docs/command-line.md) | the `grovestore` command: file commands, names and ids, output, exit codes, credentials and the MCP server                                                                  |
| [Git LFS](docs/git-lfs.md)           | keep a repository's Git LFS media in a store: setup, credentials, CI and what it gives up                                                                                   |
| [API reference](docs/reference.md)   | every export, method, option, type and error kind                                                                                                                           |
| [Example app](examples/blob-store)   | a command-line program that stores a file and reads it back                                                                                                                 |

## Agent skills

Three skills teach coding agents to use GroveStore well:

- [`grovestore`](skills/grovestore/SKILL.md): store, name, read, share and delete files, open cloud stores, serve files over HTTP and handle errors.
- [`grovestore-adapter`](skills/grovestore-adapter/SKILL.md): write a backend and prove it with the conformance suite.
- [`grovestore-git-lfs`](skills/grovestore-git-lfs/SKILL.md): move a repository's Git LFS media to your own store.

In Claude Code, run `/plugin install grovestore --marketplace clockgrove/grovestore`. For any agent that reads the [Agent Skills](https://agentskills.io) format, copy the folders from `skills/` to where it looks for skills.

## Status

GroveStore follows semantic versioning. A major release may break the public API. Minor and patch releases preserve compatibility.

## License

MIT. See [LICENSE](LICENSE).
