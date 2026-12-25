# Read from a CDN

Any static host that serves the `<base>/sha256/<hash>` layout is a read-only store. That includes a public bucket URL in front of a store you write through `s3://`. `describe()` tells your app that writes are not possible here before it tries.

```ts
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const cdn = await openBlobStore("https://cdn.example.com/media");
const { identity, operations } = await cdn.describe();
console.log(identity); // anonymous
console.log(operations.get.state); // allowed
console.log(operations.put.state); // unsupported

try {
  await cdn.put("hello");
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // unsupported
}
```

`await cdn.get(hash)` then reads `https://cdn.example.com/media/sha256/<hash>` and verifies it. To serve these reads from a stub in tests, pass your own `fetch` in the options: `openBlobStore(uri, { fetch })`.
