# Limiting get size

`get` holds the whole blob in memory. Set `maxGetBytes` on `openBlobStore(uri, { maxGetBytes })` or `new StoreRegistry({ maxGetBytes })` to refuse a larger blob: `get` fails `unsupported` with `details.operation`, `details.hash` and `details.maxGetBytes`, and stops reading once more than that many bytes have arrived. `getStream`, `getFile` and `getRangeUnverified` are not limited. For a host you do not fully trust, see [Reading from a host you do not fully trust](../adapters/https.md#reading-from-a-host-you-do-not-fully-trust).

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-limit-"));
const store = await openBlobStore(pathToFileURL(dir).href, { maxGetBytes: 4 });
const hash = await store.put(new Uint8Array(10));
try {
  await store.get(hash);
} catch (error) {
  if (isStoreError(error)) {
    console.log(error.kind); // unsupported
  }
}
```
