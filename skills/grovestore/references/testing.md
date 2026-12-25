# Test code that uses a store

Use a real `file` store in a temporary folder, or a `memory:` store when the test needs no folder; neither needs a mock and both behave like the others. To test failure paths, wrap the adapter with `withStoreFaults`, which makes chosen calls fail with a chosen kind:

```ts
import { pathToFileURL } from "node:url";
import { fileAdapter, isStoreError, openBlobStore, withStoreFaults } from "@clockgrove/grovestore";

const down = withStoreFaults(fileAdapter, ({ operation }) =>
  operation === "get" ? "unavailable" : undefined,
);
const store = await openBlobStore(pathToFileURL("media").href, { adapters: [down] });
const hash = await store.put("hello");
await store.get(hash).catch((error) => {
  console.log(isStoreError(error) && error.kind); // unavailable
});
```
