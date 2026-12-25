# Keep large blobs in another store

Send small blobs to one store and large ones to another, such as a local folder and a bucket. `maxFirstBytes` sends a blob of at most that many bytes to the first store; `route` decides from the blob's hash and size instead (give one of the two). A read tries the first store, then the second. A listing merges both stores.

```ts
import { pathToFileURL } from "node:url";
import { createTieredAdapter, openBlobStore } from "@clockgrove/grovestore";

const small = await openBlobStore(pathToFileURL("small").href);
const large = await openBlobStore(pathToFileURL("large").href);

const bySize = createTieredAdapter({ first: small, second: large, maxFirstBytes: 16 });
const store = await openBlobStore("tiered:", { adapters: [bySize] });
const little = await store.put("tiny");
const big = await store.put("a blob of more than sixteen bytes");
console.log(await small.has(little), await large.has(little)); // true false
console.log(await small.has(big), await large.has(big)); // false true

const byRule = createTieredAdapter({
  first: small,
  second: large,
  route: ({ size }) => (size % 2 === 0 ? "first" : "second"),
  scheme: "even",
});
const evenStore = await openBlobStore("even:", { adapters: [byRule] });
console.log(await small.has(await evenStore.put("four"))); // true

let count = 0;
for await (const _hash of store.list()) count += 1;
console.log(count); // 3
```
