# Test your error handling

`withStoreFaults` wraps any adapter so chosen calls fail with a chosen error kind. Use it to prove that your app does the right thing on each failure without breaking a real store. For `hash_mismatch` on `get`, it returns altered bytes, so the store's own check raises the error.

```ts
import { pathToFileURL } from "node:url";
import { fileAdapter, isStoreError, openBlobStore, withStoreFaults } from "@clockgrove/grovestore";

// Every read fails as if the disk were unreachable.
const flaky = withStoreFaults(fileAdapter, (call) =>
  call.operation === "get" ? "unavailable" : undefined,
);
const store = await openBlobStore(pathToFileURL("media").href, { adapters: [flaky] });

const hash = await store.put("hello");
try {
  await store.get(hash);
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind, error.details.injected); // unavailable true
}

// Corrupted bytes on read are caught by the store's hash check.
const corrupt = withStoreFaults(fileAdapter, (call) =>
  call.operation === "get" ? "hash_mismatch" : undefined,
);
const checked = await openBlobStore(pathToFileURL("media").href, { adapters: [corrupt] });
try {
  await checked.get(hash);
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // hash_mismatch
}
```

`inject` receives `{ operation, hash? }`, where `operation` is `open`, `describe`, `put`, `get`, `has`, `list`, `remove`, `share` or `upload`, and returns an error kind or `undefined`. `put` covers `putStream` and `putFile`; `get` covers `getStream` and `getFile`.
