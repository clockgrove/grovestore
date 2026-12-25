# Read through a local cache

Keep recent blobs from an origin in a local folder, within a size limit. A read of a blob the cache lacks reads the origin and keeps the blob; the next read comes from the folder. Past `maxBytes` the least recently used blobs are removed. A cached blob never goes stale, because its hash names its bytes; a damaged one fails its check and is read from the origin again. Listing, writes and removals go to the origin, because the folder holds only some blobs.

```ts
import { pathToFileURL } from "node:url";
import { createCacheAdapter, openBlobStore } from "@clockgrove/grovestore";

const origin = await openBlobStore(pathToFileURL("origin").href);
const cache = await openBlobStore(pathToFileURL("cache").href);
const hash = await origin.put("hello");

const adapter = createCacheAdapter({ origin, cache, maxBytes: 10_000_000 });
const store = await openBlobStore("cache:", { adapters: [adapter] });

console.log(await cache.has(hash)); // false
console.log(new TextDecoder().decode(await store.get(hash))); // hello
console.log(await cache.has(hash)); // true
```

In production the origin is often an `https://` CDN or an `s3://` bucket; the code does not change.
