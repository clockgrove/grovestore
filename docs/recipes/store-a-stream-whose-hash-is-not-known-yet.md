# Store a stream whose hash is not known yet

When the hash and size are not known up front, `put(stream)` writes the bytes to a temporary file while it hashes them, then stores them under their hash. It resolves the hash; `store.blob(hash).stat()` gives the size. Memory stays flat. `maxSize` stops a stream that runs past a cap, and `tempDir` names the folder for the temporary file.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = await openBlobStore(pathToFileURL(dir).href);

const encoder = new TextEncoder();
const body = new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of ["frame ", "0001", " ready"]) controller.enqueue(encoder.encode(chunk));
    controller.close();
  },
});

const hash = await store.put(body, {
  maxSize: 1024,
  tempDir: tmpdir(),
});
console.log((await store.blob(hash).stat()).size); // 16
console.log(await store.has(hash)); // true
```

A stream longer than `maxSize` fails `invalid_input` with `details.maxSize` as soon as it passes the cap, and the stream is cancelled. On failure or abort nothing appears under a key and the temporary file is removed.

## Hosts with little local disk

The stream needs up to its size free in `tempDir` until the call settles. A file store needs the same again in its own folder.

- Set `maxSize` so a stream that is too large fails early instead of filling the disk.
- Point `tempDir` at a volume with room.
- A `tempDir` on tmpfs or another RAM-backed folder keeps the bytes in memory, so memory then grows with the stream.
- A full disk fails `unavailable` with `details.code` `"ENOSPC"`.
- When the hash and size are known up front, `putStream` skips the initial hashing pass. A [fallback with multiple stores](../reference/combined-stores.md) uses a temporary file on Node to replay the stream after the main store accepts it.
