# Combined stores

| Export | Kind | What it is |
| --- | --- | --- |
| `createFallbackAdapter` | function | Builds an adapter that reads from stores in order and writes to the main store before its copies (`FallbackStoreOptions`) |
| `createCacheAdapter` | function | Builds an adapter that keeps recent blobs of an origin store in a cache store (`CacheStoreOptions`) |
| `createTieredAdapter` | function | Builds an adapter that sends each blob to one of two stores by size or rule (`TieredStoreOptions`) |

Types: `CacheStoreOptions`, `FallbackStoreOptions`, `TierChoice`, `TieredStoreOptions`.

A combined store is a `StoreAdapter` built over `BlobStore`s your app has already opened. Pass it to `openBlobStore` in `adapters` and open its scheme; the URI path is ignored. When to combine stores: [Combine stores](../concepts/combine-stores.md).

```ts
import type {
  BlobStore,
  CacheStoreOptions,
  FallbackStoreOptions,
  StoreAdapter,
  TieredStoreOptions,
} from "@clockgrove/grovestore";

declare function createFallbackAdapter(options: FallbackStoreOptions): StoreAdapter;
declare function createCacheAdapter(options: CacheStoreOptions): StoreAdapter;
declare function createTieredAdapter(options: TieredStoreOptions): StoreAdapter;
declare const origin: BlobStore;
```

Each builder throws `StoreError` of kind `invalid_input` for a bad option. A combined store offers no `removeIf`, `share`, `uploadLink`, resumable `putFile` or `records`, so `openFiles` cannot use one, and `describe()` reports `share` and `upload` as `unsupported`. It offers `getRangeUnverified`, `remove`, `list` and `listEntries` where its stores do (as each builder says). `describe()` joins the stores' identities with `+`. A store that cannot describe itself counts as `unknown` for every operation.

## createFallbackAdapter

`FallbackStoreOptions`:

| Option | Type | Effect |
| --- | --- | --- |
| `stores` | `BlobStore[]` | the stores to read from in order; the first is the main store; at least one |
| `write` | `"all" \| "first"` | `"all"` (default): a write goes to every store and fails when one fails; `"first"`: it goes to the first store, whose failure fails the call, then to the others, whose failures are ignored |
| `olderList` | `boolean` | when the main store's list is `unavailable`, list from the next store that answers; those entries may be older. Default `false`: the error is thrown |
| `scheme` | `string` | the scheme the adapter opens; default `"fallback"` |

Writes run in order. If the first store refuses a write, the others receive nothing and keep any copies they already hold. With `"all"`, a later failure stops the write and leaves earlier successes in place. With `"first"`, the remaining copies are tried even if one fails.

On Node, a fallback with multiple stores saves `putStream` input in a temporary file as the first store reads it. Allow space for the declared size in the system temporary folder. Each copy reopens that file, which is removed when the call settles. Without a filesystem, each copy streams the accepted blob from the main store, which must allow reads. For `putFile` and `put` of a Blob, File or stream, the fallback reopens the input or its temporary file for each store.

A read (`get`, `stat`, `getStream`, `getRangeUnverified`) tries the stores in order and moves on after an error of kind `unavailable`, `not_found` or `hash_mismatch`; any other error is thrown. A stream moves on only when it fails before its first byte; after that the error reaches the reader. `has` is `true` when any store has the blob and throws only when no store answered. When every store fails, the call throws `not_found` if every store said `not_found`, and otherwise the first error of another kind. `remove` runs on every store that offers it and is `true` when any removed the blob. `list` and `listEntries` come from the first store, or with `olderList` from the next one that answers only when the failure is `unavailable` and nothing was yielded yet. `describe()` reports `get` and `has` as the most capable of the stores; `put` as the least capable with `write: "all"` and the first store's with `"first"`; `list` as the first store's, or with `olderList` the most capable; `remove` as the least capable; `auth` is the first store's.

## createCacheAdapter

`CacheStoreOptions`:

| Option | Type | Effect |
| --- | --- | --- |
| `origin` | `BlobStore` | the store that holds every blob |
| `cache` | `BlobStore` | where recent blobs are kept, typically a `file:` folder; it must offer `listEntries` and `remove`. Default: a store in memory |
| `maxBytes` | `number` | the most bytes the cache keeps, a positive safe integer |
| `maxBlobBytes` | `number` | the largest blob the cache keeps, a positive safe integer at most `maxBytes`; default `maxBytes` |
| `scheme` | `string` | the scheme the adapter opens; default `"cache"` |

A read serves a cached blob through the cache store's own check; otherwise it reads the origin and keeps the blob when it fits `maxBlobBytes`. Past `maxBytes` the least recently used blobs are removed from the cache; a read of a cached blob counts as a use. A cached copy that is damaged (`hash_mismatch`) or gone (`not_found`) is dropped and read from the origin again; an `unavailable` cache is skipped and the origin answers. A stream is kept only when it ends with the blob whole and within `maxBlobBytes`. On open, the cache's existing blobs are indexed by modified time and evicted down to `maxBytes`. `put`, `putStream`, `remove`, `list` and `listEntries` go to the origin (a `put` also fills the cache; `putStream` does not; `remove` also drops the cached copy), and the cache store offers `remove` and `list` only where the origin does. `describe()` reports `get` as the more capable of origin and cache, and `has`, `put`, `list`, `remove` and `auth` as the origin's; the identity is `<origin> + <cache>`.

## createTieredAdapter

`TieredStoreOptions` (give exactly one of `maxFirstBytes` and `route`):

| Option | Type | Effect |
| --- | --- | --- |
| `first` | `BlobStore` | the first store |
| `second` | `BlobStore` | the second store |
| `maxFirstBytes` | `number` | a blob of at most this many bytes goes to `first`, a larger one to `second`; a non-negative safe integer |
| `route` | `(blob: { hash: string; size: number }) => TierChoice` | chooses the store for a blob; `TierChoice` is `"first" \| "second"` |
| `scheme` | `string` | the scheme the adapter opens; default `"tiered"` |

A read tries `first`, then `second` only after `not_found`; any other error is thrown (a stream moves on only before its first byte). `has` is `true` when either has the blob. `remove` runs on both and is `true` when either removed it. `list`, `listEntries`, `remove` and `getRangeUnverified` exist only when both stores offer them; a listing merges both stores and yields each hash once. `describe()` reports `get` and `has` as the more capable of the two, and `put`, `list` and `remove` as the less capable; `auth` is the first store's.
