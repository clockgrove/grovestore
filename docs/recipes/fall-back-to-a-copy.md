# Fall back to a copy

Read from a main store and, when it lacks a blob or cannot be reached, from a copy. A read is checked against its hash in every store, so a damaged copy is skipped and never served. With the default `write: "all"` a write goes to both stores and fails when one fails; `write: "first"` writes to the main store, then tries the copy and ignores its failure. [Copy every blob to another store](copy-every-blob-to-another-store.md) fills a copy that is behind. Entries are listed from the main store: a copy can lag, so a list from it could miss new blobs or show removed ones ([why](../concepts/listing.md)).

```ts
import { pathToFileURL } from "node:url";
import { createFallbackAdapter, openBlobStore } from "@clockgrove/grovestore";

const main = await openBlobStore(pathToFileURL("main").href);
const copy = await openBlobStore(pathToFileURL("copy").href);
const older = await copy.put("only in the copy");

const adapter = createFallbackAdapter({ stores: [main, copy], write: "first" });
const store = await openBlobStore("fallback:", { adapters: [adapter] });

console.log(await main.has(older)); // false
console.log(new TextDecoder().decode(await store.get(older))); // only in the copy

const fresh = await store.put("new");
console.log(await main.has(fresh)); // true
console.log(await copy.has(fresh)); // true
```
