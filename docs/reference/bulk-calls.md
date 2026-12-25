# Bulk calls

| Export | Kind | What it is |
| --- | --- | --- |
| `runMany` | function | Runs your own per-input work over many inputs, a bounded number at a time |
| `putFiles` | function | Stores many files with `putFile` and yields each hash |
| `getFiles` | function | Writes many blobs to files with `getFile` |
| `hasMany` | function | Checks many hashes with `has` |
| `removeMany` | function | Removes many blobs with `remove` or `removeIf` |
| `DEFAULT_BULK_CONCURRENCY` | constant | `8`: how many calls a bulk call runs at once |

Types: `BulkInputs`, `BulkOptions`, `BulkResult`, `BulkWorkOptions`, `FileTarget`, `HashInput`, `PutFilesOptions`, `RemoveManyOptions`, `RemoveTarget`.

```ts
import type {
  BlobStore,
  BulkInputs,
  BulkOptions,
  BulkResult,
  BulkWorkOptions,
  FileTarget,
  HashInput,
  PutFilesOptions,
  ReadonlyBlobStore,
  RemoveManyOptions,
  RemoveResult,
  RemoveTarget,
} from "@clockgrove/grovestore";

declare const DEFAULT_BULK_CONCURRENCY: 8;

declare function putFiles(
  store: Pick<BlobStore, "putFile">,
  paths: BulkInputs<string>,
  options?: PutFilesOptions,
): AsyncGenerator<BulkResult<string, string>>;

declare function getFiles(
  store: Pick<ReadonlyBlobStore, "getFile">,
  targets: BulkInputs<FileTarget>,
  options?: BulkOptions,
): AsyncGenerator<BulkResult<FileTarget, string>>;

declare function hasMany(
  store: Pick<ReadonlyBlobStore, "has">,
  hashes: BulkInputs<HashInput>,
  options?: BulkOptions,
): AsyncGenerator<BulkResult<HashInput, boolean>>;

declare function removeMany(
  store: Pick<BlobStore, "remove" | "removeIf">,
  targets: BulkInputs<RemoveTarget>,
  options?: RemoveManyOptions,
): AsyncGenerator<BulkResult<RemoveTarget, RemoveResult>>;

declare function runMany<I, V>(
  inputs: BulkInputs<I>,
  work: (input: I, options: BulkWorkOptions) => Promise<V>,
  options?: BulkOptions,
): AsyncGenerator<BulkResult<I, V>>;
```

Each call moves, checks or removes many blobs and yields one result per input. `inputs` is any iterable or async iterable object, so an array or a generator passes straight in, and `hasMany` and `removeMany` take `store.list()` and `store.listEntries()` as they are; `putFiles` takes file paths and `getFiles` takes `{ hash, path }`, so map a listing to those first. A string or any other non-iterable `inputs` rejects `invalid_input`. A result is `{ input, ok: true, value }` or `{ input, ok: false, error }`, where `error` is the `StoreError` that call failed with; one failed input does not stop the others.

| Call | Input | `value` of an ok result |
| --- | --- | --- |
| `putFiles(store, paths)` | file paths | the blob's hash; the option `refresh` is passed to each `putFile` |
| `getFiles(store, targets)` | `{ hash, path }` | the `path` written |
| `hasMany(store, hashes)` | hashes, or objects with a `hash` such as entries | `true` when the store holds the blob |
| `removeMany(store, targets)` | hashes, or `{ hash, condition? }` | a [`RemoveResult`](guarded-removal.md) |
| `runMany(inputs, work)` | anything | what `work(input, { signal })` returns |

| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `concurrency` | `number` | `DEFAULT_BULK_CONCURRENCY` | How many calls run at once; a positive safe integer, else the call rejects `invalid_input`. `DEFAULT_BULK_CONCURRENCY` is `8` |
| `stopOnError` | `boolean` | `false` | Stops at the first failed input: no new work starts, running calls are aborted and iteration rejects with that `StoreError` |
| `signal` | `AbortSignal` | none | Aborts the whole call: no new work starts, running calls get the signal and end, and iteration rejects with `signal.reason` |

Results arrive in completion order, not input order; match them by `input`. Inputs are pulled only as slots free up, so memory stays flat however many inputs there are, even for a listing of millions of hashes. Breaking out of the loop also ends the running calls. A value thrown that is not a `StoreError`, such as a bug in your `work` function, ends the iteration with that value.

`removeMany` takes the option `condition`, the same [`RemoveCondition`](guarded-removal.md) as `removeIf`, for every input that has none of its own; a `{ hash, condition }` input overrides it. With a condition it calls `removeIf`; without one it calls `remove`, and a `false` becomes `{ status: "kept", reason: "missing" }`. Its value is always a `RemoveResult`. A store with neither method fails `unsupported`.

`runMany` is the runner the other four share. Pass your own work, and hand its `signal` to each store call so a stop or an abort reaches the call. Recipes: [copy every blob to another store](../recipes/copy-every-blob-to-another-store.md) and [sweep blobs no record uses](../recipes/sweep-blobs-no-record-uses.md).
