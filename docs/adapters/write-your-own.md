# Write your own adapter

An adapter is a `scheme` and an `open(uri, context)` that returns a `StoreBackend`. The backend offers an operation by having its method: `describe`, `get` and `has` are required, the rest optional.

This adapter keeps blobs in a `Map` and is complete. It copies what it is given and what it returns, because a caller may change its buffer after `put`, or the one `get` returned, and the stored blob must not change. Register it with the `adapters` option:

```ts
import { openBlobStore, StoreError } from "@clockgrove/grovestore";
import type { StoreAdapter } from "@clockgrove/grovestore";

const blobs = new Map<string, Uint8Array>();

const mapAdapter: StoreAdapter = {
  scheme: "map",
  open: () => ({
    describe: async () => ({ identity: "process", auth: "local" }),
    get: async (hash) => {
      const bytes = blobs.get(hash);
      if (!bytes) throw new StoreError("not_found", `No blob ${hash}`);
      return bytes.slice();
    },
    has: async (hash) => blobs.has(hash),
    put: async (hash, bytes) => {
      blobs.set(hash, bytes.slice());
    },
    list: async function* () {
      yield* blobs.keys();
    },
    remove: async (hash) => blobs.delete(hash),
  }),
};

const store = await openBlobStore("map://scratch", { adapters: [mapAdapter] });
const bytes = new TextEncoder().encode("hello");
const hash = await store.put(bytes);
console.log(hash); // 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
bytes[0] = 0;
(await store.get(hash))[0] = 0;
console.log(await store.blob(hash).text()); // hello
console.log(await store.remove?.(hash)); // true
console.log((await store.describe()).operations.share.state); // unsupported
```

The full shapes:

```ts
import type {
  AuthKind,
  BlobStat,
  CallOptions,
  CredentialAnswer,
  CredentialKind,
  ListOptions,
  OperationReport,
  PartUpload,
  RemoveCondition,
  RemoveResult,
  StoreEntry,
  WriteIdentity,
  BackendShareOptions,
  SharedLink,
  StoreOperation,
  UploadLink,
  UploadLinkOptions,
} from "@clockgrove/grovestore";

interface StoreAdapter {
  readonly scheme: string; // lowercase, without ":"
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

interface AdapterContext {
  credential(request: {
    accepts: CredentialKind[];
    operations: StoreOperation[];
  }): Promise<CredentialAnswer | undefined>;
  fetch: typeof fetch; // for HTTP, so a test can replace the transport; it fails a request that moves no bytes for idleTimeoutMs
  idleTimeoutMs?: number; // the configured idle timeout, for a client that does not use fetch
  maxGetBytes?: number; // the largest blob get may read into memory; unset means no limit
}

interface StoreBackend {
  describe(options?: CallOptions): Promise<{
    identity: string;
    auth: AuthKind;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
    versioning?: "on" | "off" | "unknown";
  }>;
  get(hash: string, options?: CallOptions): Promise<Uint8Array>; // throw a not_found StoreError when absent
  has(hash: string, options?: CallOptions): Promise<boolean>;
  put?(hash: string, bytes: Uint8Array, options?: CallOptions): Promise<void>;
  putStream?(
    hash: string,
    source: () => ReadableStream<Uint8Array>,
    options: { size: number; signal?: AbortSignal },
  ): Promise<void>;
  getStream?(
    hash: string,
    options?: CallOptions & { maxBytes?: number }, // maxBytes: set by a get under maxGetBytes; a backend that knows the size up front may fail unsupported early
  ): Promise<ReadableStream<Uint8Array>>;
  getRange?(hash: string, range: ByteRange, options?: CallOptions): Promise<RangeRead>; // { stream, start }
  list?(options?: ListOptions): AsyncIterable<string>; // with `after`, only hashes greater than it, ascending; needs resumesList
  stat?(hash: string, options?: CallOptions): Promise<BlobStat>; // from metadata; throw a not_found StoreError when absent
  listEntries?(options?: ListOptions): AsyncIterable<StoreEntry>;
  resumesList?: boolean; // set when list and listEntries honour `after` and yield ascending hashes
  writeIdentity?(hash: string, options?: CallOptions): Promise<WriteIdentity | undefined>; // identity for removeIf, undefined if absent
  removeIf?(hash: string, condition: RemoveCondition, options?: CallOptions): Promise<RemoveResult>;
  remove?(hash: string, options?: CallOptions): Promise<boolean>;
  shareMaxExpiresInS?: number; // the longest link `share` can make; the store refuses more
  shareResponseHeaders?: boolean; // set when `share` signs contentType and contentDisposition into its links
  share?(hash: string, options: BackendShareOptions): Promise<SharedLink>;
  parts?: PartUpload; // resumable uploads: parts that outlive the call, joined under the hash at the end
  uploadMaxExpiresInS?: number; // the longest link `uploadLink` can make; the store refuses more
  uploadLink?(hash: string, options: UploadLinkOptions): Promise<UploadLink>;
}
```

## In Workers

An adapter that needs no disk also works in Cloudflare Workers and other runtimes with no file system. Open it through the core entry (`@clockgrove/grovestore/core`, or `@clockgrove/grovestore` under the `workerd` condition) and pass it in `adapters`. The adapter must not import Node's file modules. The core registers `https`, `memory` and `s3`; `createR2Adapter(env.BUCKET)` builds the `r2` adapter for a binding (see [r2](r2.md)). See [Runtimes without a file system](../reference/runtimes-without-a-file-system.md).

## What the store does for you

The store wraps your backend, so every adapter behaves the same:

- It validates every hash before your backend is called.
- `put` computes the hash and calls `backend.put(hash, bytes)`. Store the bytes under that hash.
- `get` and `getStream` results are checked against the hash ([Integrity](../concepts/integrity.md)).
- `putStream(hash, source, { size })` gets a `source` that opens the verified body from its start. Call it again to restart a write. Its streams error `hash_mismatch` at their end instead of ending, so make nothing visible under the key unless a stream ended cleanly.
- `put` and `putStream` may resolve `"held"` when the store already held the blob and wrote none of its bytes, which lets `onProgress` report `skipped`; resolving nothing reports a plain transfer.
- A backend with only `put` still serves `putStream` and `putFile` (the store collects the verified bytes). A backend with only `putStream` still serves `put`. A backend without `getStream` serves `getStream` and `getFile` from `get`.
- `getRange(hash, { offset, length? })` returns `{ stream, start }`, where `start` is the byte the stream actually begins at: at most `offset`, and `0` when the server sent the whole blob. An `offset` at or past the end gives an empty stream with `start` equal to `offset`. An absent blob throws `not_found`. The store skips and trims to the range and does not verify it; a `start` past `offset` fails `unavailable`. With it, the store offers `getRangeUnverified` and `getFile` resumes a broken body.
- A backend without `stat` still serves `stat`: the store reads the blob through the verified stream (`getStream`, or `get`) and counts its bytes, with no `modifiedAt`, so it costs a full read. Add `stat` to answer from metadata. The store rejects an answer whose `size` is not a non-negative integer or whose `modifiedAt` is not finite as `unavailable`. A call to `stat` counts as `has` for what the store learns.
- `list` and `listEntries` take `after`, a hash to carry on from. The store rejects an `after` that is not 64 lowercase hex characters with `invalid_input`, and rejects any `after` with `unsupported` unless the backend sets `resumesList`; `describe().operations.list.resumes` reports it. A backend that sets it must honour `after` and yield ascending hashes. The store also drops any hash the backend yields that is not after `after`. Calls without `after` are unchanged.
- `parts` makes `putFile` resumable and adds `abandonUpload`; `describe()` reports `put` with `resumes: true` and your `removesParts`. `PartUpload` is `{ minPartBytes, maxPartBytes, maxParts, removesParts, begin, listParts, sendPart, complete, abandon }`. The store reads the file, picks a part size within your limits, hashes each part (sha256 and md5) and calls `begin(hash, size)` for an upload id, which must carry no credential because it goes in the caller's token. `listParts(hash, id)` returns the `StoredPart`s you hold (`{ number, size, sha256?, md5? }`, numbers from 1, checksums lowercase hex) and throws `not_found` when you know the upload is gone; where you cannot tell, return none and every part is sent again; give the checksum you can verify and omit the one you cannot, and a part with neither counts as missing. `sendPart(hash, id, part)` stores an `OutgoingPart` (`{ number, bytes, sha256, md5 }`, already checked against the file), replacing any part of that number. `complete(hash, id, parts)` joins parts 1 to n so the blob shows only now (resolve `"held"` when it was already there) and removes parts you keep apart. `abandon(hash, id)` removes the parts and resolves whether it could. The store compares what `listParts` returns with the file and sends again any part that differs, and fails `hash_mismatch` with `details.reason` `"changed"` when the file itself changed, so a backend only reports; it keeps the parts when a call is aborted or fails.
- A backend with neither `put` nor `putStream` makes every write fail `unsupported`.
- Every method gets the caller's `{ signal }` as its last argument (`putStream` gets `{ size, signal }`, `share` gets `{ expiresInS, signal }` plus `contentType` and `contentDisposition` when asked, and `uploadLink` gets `{ size, expiresInS, signal }`). A backend that ignores it still behaves: the store rejects an aborted call with the signal's reason itself, and errors the stream `source()` hands to `putStream`, so a conforming backend never commits an aborted write. Read `options.signal` to stop work early, for example to pass it to a client. Adapters written before `signal` existed keep working unchanged.
- Anything your backend or `open` throws that is not a `StoreError` becomes `unavailable` with the original as `cause`. A `StoreError` passes through unchanged.
- `describe()` reports a method you lack as `unsupported` by `adapter`, and an operation you have but did not report as `unknown` by `adapter`.
- `uri` and `describe().uri` have the username and password removed.

An adapter that needs a secret calls `context.credential({ accepts, operations })` and uses the answer ([Credential sources](../concepts/credential-sources.md)). Registering an adapter for any built-in scheme replaces the built-in one.
