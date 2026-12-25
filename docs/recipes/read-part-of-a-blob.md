# Read part of a blob

`getRangeUnverified` streams just a byte range, such as the head of a large file. The bytes are **not checked against the hash**: only a whole read (`get`, `getStream` or `getFile`) is verified. A range past the end stops at the end, and an offset at or past the end gives an empty stream. Every built-in adapter offers it; check `store.getRangeUnverified` before you call.

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const hash = await store.put("hello world");

if (store.getRangeUnverified) {
  const stream = await store.getRangeUnverified(hash, { offset: 6, length: 5 });
  console.log(await new Response(stream).text()); // world
}
```

`withStoreFaults` treats a range read as `get`, so `inject` reaches it the same way.
