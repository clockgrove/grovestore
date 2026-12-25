# Combine stores

Three builders make one store out of stores your app has already opened. Each returns a `StoreAdapter`; pass it to `openBlobStore` in `adapters` and open its scheme. The options are in the [reference](../reference/combined-stores.md).

- A fallback store (`createFallbackAdapter`) reads from the first store and moves on to the next when a store lacks the blob, cannot be reached or holds a damaged copy. A write goes to every store, or to the first and then the others.
- A cache store (`createCacheAdapter`) keeps recent blobs from an origin in a cache store, typically a `file:` folder, within a size limit. The origin holds every blob.
- A tiered store (`createTieredAdapter`) sends each written blob to one of two stores, by size or by a rule, and reads from either.

Every read is still checked against its hash. A damaged copy in a fallback or cache store is skipped and the next store answers; it is never served. `describe()` joins the stores' identities with `+` and reports each operation as what the stores together can do, and `share` and `upload` as `unsupported`.

```ts
import { pathToFileURL } from "node:url";
import { createFallbackAdapter, openBlobStore } from "@clockgrove/grovestore";

const main = await openBlobStore(pathToFileURL("main").href);
const copy = await openBlobStore(pathToFileURL("copy").href);
const hash = await copy.put("only in the copy");

const adapter = createFallbackAdapter({ stores: [main, copy] });
const combined = await openBlobStore("fallback:", { adapters: [adapter] });
console.log(await main.has(hash)); // false
console.log(new TextDecoder().decode(await combined.get(hash))); // only in the copy
console.log((await combined.describe()).operations.share.state); // unsupported
```
