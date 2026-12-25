# Put a deadline on a call

Pass `AbortSignal.timeout(ms)` to bound a whole call. A call that runs out of time rejects with the signal's `TimeoutError`, which is not a `StoreError`; a store failure still is. Aborting a write leaves nothing under the key.

```ts
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const folder = await mkdtemp(join(tmpdir(), "blobs-"));
const path = join(folder, "report.bin");
await writeFile(path, "report");
const store = await openBlobStore(pathToFileURL(join(folder, "store")).href);

const signal = AbortSignal.timeout(10_000);
try {
  const hash = await store.putFile(path, { signal });
  console.log(await store.has(hash)); // true
} catch (error) {
  if (isStoreError(error)) console.log(`store failed: ${error.kind}`);
  else if (signal.aborted) console.log("out of time");
  else throw error;
}
```
