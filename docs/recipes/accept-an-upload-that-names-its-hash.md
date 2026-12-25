# Accept an upload that names its hash

When a client sends the hash and size with an upload, stream the body straight into the store with `putStream`. The store hashes while it writes. If the bytes or their count differ, the call fails `hash_mismatch` and nothing appears under the key.

```ts
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("uploads").href);

// What a client sends: the hash and size it claims, and the body as a web stream.
const body = new TextEncoder().encode("frame 0001");
const claimed = createHash("sha256").update(body).digest("hex");

await store.putStream(claimed, new Blob([body]).stream(), { size: body.length });
console.log(await store.has(claimed)); // true

// A body that does not match its claimed hash is refused and leaves nothing behind.
const forged = new TextEncoder().encode("frame 0002");
const forgedHash = createHash("sha256")
  .update(new TextEncoder().encode("frame 0003"))
  .digest("hex");
try {
  await store.putStream(forgedHash, new Blob([forged]).stream(), { size: forged.length });
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // hash_mismatch
}
console.log(await store.has(forgedHash)); // false
```

In a Node HTTP server, `Readable.toWeb(request)` from `node:stream` turns the request body into the web stream `putStream` takes. When the client does not send a hash, write the body to a temporary file and use `putFile`, which hashes the file first.
