# Blob store

A blob store keeps bytes under their content hash: the key of a blob is the lowercase sha256 hex of its bytes (64 characters), so the same bytes are always the same blob and a reader can check what it got. A store is a folder, a web address or a bucket. No server is needed.

```ts
import { openBlobStore } from "@clockgrove/grovestore";
```

## Example

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "blobs-"));
const store = await openBlobStore(pathToFileURL(root).href);

const hash = await store.put(new TextEncoder().encode("hello"));
console.log(await store.has(hash)); // true
console.log(new TextDecoder().decode(await store.get(hash))); // hello

const description = await store.describe();
console.log(description.identity); // <your OS user>
console.log(description.auth); // local
console.log(description.operations.put.state); // allowed
console.log(description.operations.put.learnedBy); // probe
```

## URIs and built-in adapters

`openBlobStore(uri)` picks the adapter by the URI's scheme. Three adapters are built in.

**`file://`** is a folder: `<root>/sha256/<hex>` holds each blob's raw bytes. It supports `put`, `get`, `has`, `list` and `remove`; `share` is unsupported. `put` writes a temporary file and renames it, and putting bytes already stored changes nothing. It streams natively: `putStream` writes `.<hash>.<uuid>.tmp` in `<root>/sha256` and renames it onto the key only after the stream ended cleanly (it returns without writing when the blob is already there, and removes the temporary file on any failure), and `getStream` opens the blob first, so an absent blob rejects `not_found` before a stream is handed out. The identity is the OS user name, `auth` is `local`, and `describe()` probes `<root>/sha256`, or the nearest existing folder above it when it does not exist yet (read access for `get`, `has` and `list`, write access for `put` and `remove`), so a read only folder reports `put` as `denied`, and so does a root that is not a folder. A `file` URI that names no local path, such as one with a host other than `localhost`, is refused with `invalid_input`.

**`https://`** reads `<base>/sha256/<hex>`: `get` is a GET and `has` is a HEAD. It never sends a credential, so it reads only what the server gives anyone: the identity is `anonymous`, `auth` is `none`, `get` and `has` are `allowed` and every other operation is `unsupported`. It follows redirects, so a server that answers 301 or 302 sends the request on to the host it names. A URI with a username, password, query or fragment is refused with `invalid_input`. A 404 or 410 is `not_found` (`has` answers `false`), 401 is `unauthenticated`, 403 is `forbidden`, any other status or a network failure is `unavailable`.

**`s3://`** is a bucket on S3 or an S3-compatible store such as Cloudflare R2, served through the AWS SDK. The adapter is built in, but its SDK is an optional peer dependency (`@aws-sdk/client-s3` and `@aws-sdk/lib-storage`, both pinned to `3.1194.0`) that is imported only when an `s3` store opens, so the default install carries no AWS SDK. Install it with `npm install --save-exact @aws-sdk/client-s3@3.1194.0 @aws-sdk/lib-storage@3.1194.0`. When it is missing, opening an `s3` store is refused with `unsupported`; the message and `details.packages` (name and version of each package) and `details.install` name the packages, the version and that command.

- URI: `s3://<bucket>/<prefix>`, with the options `endpoint` (an http or https URL), `region` and `forcePathStyle` (`true` or `false`). Any other option, a username, password or fragment, a missing bucket or an invalid option value is `invalid_input`. `region` defaults to `auto` with an `endpoint` and to `us-east-1` without; R2 uses `auto`. For R2: `s3://my-bucket/blobs?endpoint=https://<account>.r2.cloudflarestorage.com&region=auto`.
- Keys: each blob is the object `<prefix>/sha256/<hex>` (`sha256/<hex>` when the prefix is empty). `list` reads the keys under that prefix that end in a 64 character hash.
- Operations: `put`, `get`, `has`, `list` and `remove`; `share` is unsupported. `putStream` and `put` upload through lib-storage, which switches to a multipart upload above its part size; `getStream` streams the object.
- No overwrite: every write sends `If-None-Match: *` on `PutObject` and on `CompleteMultipartUpload`. A 412 means the key exists, and the write counts as done once `HeadObject` confirms the object has the expected size (a different size is `unavailable`). A 409 (a conflicting delete) restarts the write once from the beginning of the stream; a second 409, or a 409 on a one-shot stream a caller gave to `putStream`, is `unavailable`.
- Checksums: with an `endpoint`, the client sets `requestChecksumCalculation` and `responseChecksumValidation` to `WHEN_REQUIRED`; on AWS the SDK defaults apply. The upload sets no whole-object checksum.
- Retries: the SDK's `standard` retry mode with its defaults, which honours a `Retry-After` header by waiting the stated time before it retries, up to 5 s beyond its own backoff; the adapter adds no retry loop of its own.
- Credentials: it asks for a `key` credential (`id`, `secret`, optional `sessionToken` and `expiresAt`). No answer is `unauthenticated` naming the accepted kind `key`; an answer of another kind is `credential_failed`; an answer already past its `expiresAt` is `expired`. Once the held key's `expiresAt` has passed, the adapter asks its sources again and signs the next request with the fresh answer.
- Errors: `details` carry `store`, `operation`, `identity`, `status` and `code`. A lapsed token (`ExpiredToken`) is `expired`; `InvalidAccessKeyId` and `SignatureDoesNotMatch` are `unauthenticated`; a 403 or `AccessDenied` is `forbidden`; a 404 is `not_found`; anything else is `unavailable`. A `HeadObject` (used by `has` and `remove`) that fails 400 or 403 carries no body, so the adapter asks again with a ranged GET (`Range: bytes=0-0`) and maps that reply: 404 is absent, 206 or 416 (an empty object) is present, and any other error is mapped by its code. A lapsed session is `expired`, `InvalidAccessKeyId` is `unauthenticated`, and a 403 `AccessDenied` is `forbidden` with `details.mayBeAbsent: true`, because a bucket that denies listing answers 403 for an absent key.
- `describe()`: `auth` is `key`. The identity is the access key id; without an `endpoint` it is the caller ARN when STS `GetCallerIdentity` answers. `versioning` is `on` for `Enabled`, `off` for `Suspended`, no status, or a `NotImplemented` answer (as R2 gives), and `unknown` for any other failure.
- Transport: `createS3Adapter({ requestHandler })` builds an adapter whose client uses that request handler, for a custom transport; register it with `adapters`.

A scheme with no adapter is refused with `unknown_scheme`; the message and `details.schemes` name the schemes available.

## BlobStore

| Method                               | Result                                                                                                                                                                     | Errors                                                                                                                                                                                                                                 |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uri`                                | the URI the store was opened with, without username or password                                                                                                            |                                                                                                                                                                                                                                        |
| `describe()`                         | a `StoreDescription`                                                                                                                                                       | `unavailable`                                                                                                                                                                                                                          |
| `put(bytes)`                         | the lowercase sha256 hex of `bytes`; putting the same bytes again is harmless                                                                                              | `unsupported` when the store takes no writes, `invalid_input` when `bytes` is not a `Uint8Array`, `forbidden`, `unavailable`                                                                                                           |
| `get(hash)`                          | the bytes                                                                                                                                                                  | `invalid_input`, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                           |
| `putStream(hash, stream, { size })`  | `hash` once `stream` (a web `ReadableStream<Uint8Array>` of exactly `size` bytes) is stored; it hashes while it sends                                                      | `invalid_input` for a bad hash, size or stream, `hash_mismatch` when the bytes or their count differ (nothing is visible under the key), `unsupported`, `unavailable` when the stream cannot be read again, `forbidden`, `unavailable` |
| `getStream(hash)`                    | a web `ReadableStream<Uint8Array>`; it errors `hash_mismatch` at its end when the bytes differ from `hash`                                                                 | `invalid_input`, `not_found`, `unauthenticated`, `forbidden`, `unavailable` before the stream is handed out; `hash_mismatch` or `unavailable` on the stream                                                                            |
| `putFile(path)`                      | the lowercase sha256 hex of the file, which is stored                                                                                                                      | `invalid_input` when the file cannot be read, `unsupported`, `hash_mismatch` when the file changes while it is sent, `forbidden`, `unavailable`                                                                                        |
| `getFile(hash, path)`                | nothing; the blob is written to a temporary file beside `path` and moved onto `path` only after a clean end, so on failure `path` is untouched and no temporary file stays | `invalid_input`, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                           |
| `has(hash)`                          | `true` or `false`                                                                                                                                                          | `invalid_input`, `unauthenticated`, `forbidden`, `unavailable`                                                                                                                                                                         |
| `list()`                             | an async iterable of hashes; present only when the adapter offers it                                                                                                       | `forbidden`, `unavailable`                                                                                                                                                                                                             |
| `remove(hash)`                       | `true` when something was removed; present only when the adapter offers it                                                                                                 | `invalid_input`, `forbidden`, `unavailable`                                                                                                                                                                                            |
| `share(hash, { expiresInSeconds? })` | a URL another party can read the bytes from; present only when the adapter offers it                                                                                       | `invalid_input`, `forbidden`, `unavailable`                                                                                                                                                                                            |

A hash argument that is not 64 lowercase hex characters is `invalid_input`, before the adapter is reached. Check `store.list`, `store.remove` and `store.share` before calling them, or read `describe()`.

## Integrity

Every `get` hashes the bytes the adapter returned and compares them with the hash asked for. A difference is `hash_mismatch` (`details.hash`, `details.actual`) and nothing is returned, so a damaged file, a tampering server or a faulty adapter never hands wrong bytes to the caller.

### Streaming

`putStream`, `getStream`, `putFile` and `getFile` work with every adapter; `put` and `get` stay for bytes in memory. `file` and `s3` stream natively and keep memory flat for large blobs (the tests run the `s3` adapter, over Versity Gateway, and the `file` adapter at 384 MiB and 768 MiB under one 256 MiB ceiling); `https`, and any adapter without `putStream` or `getStream`, holds a whole blob in memory while the store streams it. A stream passed to `putStream` is read once. The registry holds back the last chunk of every stream it verifies until the hash (and, for a write, the size) checks out, so the stream a backend or a caller reads ends cleanly only when the bytes are right; on a difference the stream errors `hash_mismatch` (`details.hash`, `details.actual`, and for a write `details.size`, `details.actualSize`) instead of ending. A backend that has only `put` receives a write's bytes collected from the verified stream; a backend that has only `get` serves `getStream` from the bytes it returns.

## describe()

```ts
interface StoreDescription {
  uri: string; // without username or password
  scheme: string; // "file", "https", ...
  identity: string; // who the store acts as: "anonymous", an OS user, a credential's identity
  auth: "none" | "local" | "bearer" | "basic" | "key";
  operations: Record<"put" | "get" | "has" | "list" | "remove" | "share", { state; learnedBy }>;
  versioning?: "on" | "off" | "unknown"; // present when the adapter reports whether the store keeps old versions
}
```

`state` of an operation:

- `allowed`: the store lets this caller do it.
- `denied`: the store implements it and refuses this caller.
- `unsupported`: the store has no such operation.
- `unknown`: the store implements it but has not said whether this caller may.

`learnedBy` says how the state is known:

- `adapter`: the adapter states it from what the store is.
- `probe`: the adapter checked the store, such as the folder's permissions, or a store call showed it (see below).
- `credential`: the credential answer the adapter holds tells it.

The registry records what it learns. A credential answer's `operations` make each operation the adapter asked for `allowed` (listed) or `denied` (omitted), `learnedBy: "credential"`. A store call that succeeds records its operation `allowed`, and one refused `forbidden` records it `denied`, both `learnedBy: "probe"`; `put`, `putStream` and `putFile` count as `put`, `get`, `getStream` and `getFile` as `get`, and `has`, `list`, `remove` and `share` as themselves. The latest thing learned wins, and it outweighs what the adapter itself reports for that operation (the `file` adapter's folder check, say). The `file` adapter asks no credential source.

An operation the adapter does not implement is always `unsupported` by `adapter`; an implemented one the adapter did not report is `unknown` by `adapter` until something is learned.

## Errors

Every failure of a store call is a `StoreError` with a `kind`, a `message`, `details` and, when there is one, a `cause`. `isStoreError(value)` tells it from other errors, and `STORE_ERROR_KINDS` lists the kinds.

| Kind                | When                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_input`     | a URI cannot be parsed or is refused by its adapter, a hash is not 64 lowercase hex characters, `put` is not given bytes, or a stream, size or file is unusable |
| `unknown_scheme`    | no adapter serves the URI's scheme                                                                                                                              |
| `not_found`         | the store has no blob with that hash                                                                                                                            |
| `hash_mismatch`     | the bytes read or written do not match the hash (or, for a write, the size) given                                                                               |
| `unauthenticated`   | the store needs credentials that were not given                                                                                                                 |
| `forbidden`         | the store refuses this caller the operation                                                                                                                     |
| `unsupported`       | the store does not offer the operation                                                                                                                          |
| `unavailable`       | the store could not be used or reached; any error an adapter throws that is not a `StoreError` becomes this, with the original as `cause`                       |
| `credential_failed` | a credential source failed or answered with something the adapter cannot use                                                                                    |
| `expired`           | a credential or token has lapsed                                                                                                                                |

## StoreRegistry and openBlobStore

`openBlobStore(uri, options)` builds a registry with the built-in adapters, adds the options and opens the URI.

```ts
interface OpenBlobStoreOptions {
  adapters?: StoreAdapter[]; // registered after the built-ins
  credentialSources?: CredentialSource[]; // asked in this order
  fetch?: typeof fetch; // used by adapters for HTTP; the global fetch when absent
}
```

To open several stores with the same adapters and sources, build a `StoreRegistry`:

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileAdapter, StoreRegistry } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const myAdapter = fileAdapter;
const mySource: CredentialSource = { name: "none", resolve: async () => undefined };

const registry = new StoreRegistry({ builtIns: true, fetch }); // both options are optional
registry.registerAdapter(myAdapter); // replaces an adapter of the same scheme
registry.registerCredentialSource(mySource); // asked after the ones registered before
console.log(registry.schemes().join(" ")); // file https s3
const root = await mkdtemp(join(tmpdir(), "blobs-"));
const store = await registry.open(pathToFileURL(root).href);
console.log((await store.describe()).scheme); // file
```

`builtIns: false` starts with no adapters. Registering an adapter for `file` or `https` replaces the built-in one.

## Writing an adapter

An adapter serves one scheme. `open` receives the parsed URI and an `AdapterContext`, and returns a `StoreBackend`.

```ts
interface StoreAdapter {
  readonly scheme: string; // lowercase, without ":"
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

interface AdapterContext {
  credential(request: {
    accepts: CredentialKind[];
    operations: StoreOperation[];
  }): Promise<CredentialAnswer | undefined>;
  fetch: typeof fetch; // for HTTP, so a test can stub the transport
}

interface StoreBackend {
  describe(): Promise<{
    identity: string;
    auth: AuthKind;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
    versioning?: "on" | "off" | "unknown";
  }>;
  get(hash: string): Promise<Uint8Array>; // throw not_found when absent
  has(hash: string): Promise<boolean>;
  put?(hash: string, bytes: Uint8Array): Promise<void>;
  putStream?(
    hash: string,
    source: () => ReadableStream<Uint8Array>,
    options: { size: number },
  ): Promise<void>;
  getStream?(hash: string): Promise<ReadableStream<Uint8Array>>;
  list?(): AsyncIterable<string>;
  remove?(hash: string): Promise<boolean>;
  share?(hash: string, options: ShareOptions): Promise<string>;
}
```

The backend offers an operation by having its method: `get`, `has` and `describe` are required, the others optional. The registry does the rest, so every adapter behaves the same:

- It validates every hash before a backend method is called.
- `put` computes the sha256 of the bytes and passes it to `backend.put(hash, bytes)`; the adapter stores the bytes under that hash.
- `get` checks the returned bytes against the hash (see Integrity).
- `putStream(hash, source, { size })` receives a `source` that opens the verified body from its start; calling it again restarts the write when the adapter needs that. The streams it returns error `hash_mismatch` at their end instead of ending cleanly, so the backend must make nothing visible under the key unless a stream ended cleanly. `getStream(hash)` returns the blob's stream; the registry verifies its hash at the end and turns an error that is not a `StoreError` into `unavailable`.
- A backend with only `put` still serves `putStream` and `putFile` (the registry collects the verified bytes); a backend with only `putStream` still serves `put` (through a source over the bytes); a backend without `getStream` serves `getStream` and `getFile` from `get`.
- A backend with neither `put` nor `putStream` makes every write fail with `unsupported`.
- Anything a backend or `open` throws that is not a `StoreError` becomes `unavailable` with the original as `cause`; a `StoreError` passes through unchanged.
- `describe()` reports a method the backend lacks as `unsupported` by `adapter`, and an operation the backend has but did not report as `unknown` by `adapter`.
- `uri` and `describe().uri` have the username and password removed.

An adapter that needs a credential calls `context.credential({ accepts, operations })` and uses the answer.

## Credential sources

A credential source gives an adapter the secret it needs, so the adapter and the app never share one way of keeping secrets.

```ts
interface CredentialSource {
  readonly name: string;
  resolve(request: CredentialRequest): Promise<CredentialAnswer | undefined>;
}
```

Sources are asked in registration order, `credentialSources` first to last.

### Request

`resolve` receives a `CredentialRequest`:

- `scheme`: the store's scheme.
- `uri`: the store's URI, without credentials.
- `accepts`: the credential kinds the adapter can use, in its order of preference: `"bearer"`, `"basic"` or `"key"`.
- `operations`: the operations the adapter means to use the credential for.

### Answer

`resolve` returns one of three answers, or `undefined`:

- `{ kind: "bearer", token, identity?, expiresAt?, operations? }`
- `{ kind: "basic", username, password, identity?, operations? }`
- `{ kind: "key", id, secret, sessionToken?, expiresAt?, identity?, operations? }`

`identity` is who the credential acts as, `operations` which operations it permits, and `expiresAt` (a `Date`, bearer and key) when it stops working. A key answer may carry a `sessionToken` that goes with the key.

`undefined` means this source has nothing for the request and the next source is asked. The first answer wins, and the adapter gets `undefined` when no source answers. An answer whose `kind` is not in `accepts` is a `credential_failed` error.

### Errors

To stop trying further sources with an error, throw a `StoreError` of kind `unauthenticated`, `forbidden` or `credential_failed`; it reaches the caller unchanged. Any other thrown value becomes `credential_failed` naming the source, with the thrown value as `cause`. What no answer means is the adapter's decision: the built-in `https` adapter asks for none and sends none, while another adapter may fail with `unauthenticated`.

## Proving an adapter

`runStoreSuite` runs the conformance checks against an adapter and reports each one. It needs no test framework. `withStoreFaults` wraps an adapter so a chosen call fails with a chosen error kind, to prove that the adapter's callers see it.

```ts
interface StoreSuiteOptions {
  adapter: StoreAdapter;
  uri: string; // a store the suite may write to, when the adapter allows writes
  place?: (hash: string, bytes: Uint8Array) => Promise<void>; // writes raw bytes under a hash, bypassing the store
  credentialSources?: CredentialSource[];
  fetch?: typeof fetch;
}

interface StoreSuiteReport {
  passed: boolean;
  checks: { name: string; status: "passed" | "failed" | "skipped"; error?: string }[];
  skipped: string[]; // names of the skipped checks, in run order
}
```

`place` is needed for a read only store, which the suite cannot write to, and to plant wrong bytes so the suite can see `hash_mismatch` raised. A check that needs something the store lacks is `skipped`, and `skipped` lists the names of those checks in run order.

`withStoreFaults(adapter, inject)` calls `inject({ operation, hash? })` before each call (`operation` is `open`, `describe`, `put`, `get`, `has`, `list`, `remove` or `share`). When it returns an error kind, the call throws that `StoreError`; for `hash_mismatch` on `get` it returns altered bytes instead, so the store's own hash check raises it.

```ts
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileAdapter, openBlobStore, runStoreSuite, withStoreFaults } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "blobs-"));
const report = await runStoreSuite({
  adapter: fileAdapter,
  uri: pathToFileURL(root).href,
  place: async (hash, bytes) => {
    await mkdir(join(root, "sha256"), { recursive: true });
    await writeFile(join(root, "sha256", hash), bytes);
  },
});
console.log(report.passed); // true
console.log(report.checks.filter((check) => check.status === "failed").length); // 0

const adapter = withStoreFaults(fileAdapter, (call) =>
  call.operation === "put" ? "unavailable" : undefined,
);
const store = await openBlobStore(pathToFileURL(root).href, { adapters: [adapter] });
try {
  await store.put(new Uint8Array([1]));
} catch (error) {
  console.log((error as { kind: string }).kind); // unavailable
}
```

## Testing the s3 adapter

The tests prove the adapter offline: a scripted `requestHandler` stub answers as AWS and as R2 do, and a pinned Versity Gateway 1.12.0 binary, which the tests download and check against its published checksums, serves a real S3 API on the machine.

## Versioning

The store API is part of the package's public API and follows its semver `version`. While the version is 0.x, a minor release may break it and a patch release does not. Version 1.0 fixes it.

The package's `exports` points to the compiled `dist/`, JavaScript and type declarations, because Node does not run TypeScript from `node_modules`. `prepack` builds `dist/` whenever the package is packed: it runs the compile of `pnpm build` (`tsc -p tsconfig.build.json`), which turns `src/` to JavaScript and type declarations. Code inside the checkout imports `src/` by path and needs no build.
