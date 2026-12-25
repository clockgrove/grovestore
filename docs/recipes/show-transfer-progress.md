# Show transfer progress

`onProgress` takes `{ bytes, total?, skipped? }`. `putFile` and `putStream` know `total` on every call; `getFile` gives it on the last call. Every successful transfer ends with a call where `bytes` equals `total`.

```ts
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore, type TransferProgress } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = await openBlobStore(pathToFileURL(join(dir, "store")).href);
const source = join(dir, "source.bin");
await writeFile(source, new Uint8Array(1024 * 1024));

let last: TransferProgress | undefined;
const hash = await store.putFile(source, {
  onProgress(progress) {
    last = progress;
    if (progress.total) console.error(`${Math.floor((progress.bytes / progress.total) * 100)}%`);
  },
});
console.log(last?.bytes === last?.total); // true

await store.getFile(hash, join(dir, "copy.bin"), {
  onProgress(progress) {
    last = progress;
  },
});
console.log(last?.bytes === 1024 * 1024); // true
```

Calls come at most one per 100 ms, plus the first and the last. A callback that throws is dropped for the rest of that call and the transfer goes on.
