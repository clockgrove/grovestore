# Compressed files

`put(source, { compress: true })` gzips the content and keeps the gzip only when it is strictly smaller; otherwise the content is stored as it is, with no `encoding` field (empty content never shrinks). Memory stays flat: a string, bytes or `Blob` is read twice, and a stream waits in a temporary file first, so a stream source fails `unsupported` where there is no file system, as `put` of a stream does.

A compressed entry describes the stored gzip and the original side by side: `hash` and `size` are the gzip blob's, and `encoding` (`"gzip"`), `originalHash` and `originalSize` are the original's. Markers, `withHash`, `sweep` and `erase` work on the stored (gzip) hash. `files.read(entry)` (or an id) returns a stream of the original bytes: it unpacks a gzip entry and fails `hash_mismatch` at the end when the bytes do not match `originalHash` and `originalSize`, and it reads a plain entry through `getStream`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));

const text = "grove ".repeat(1000);
const entry = await files.put(text, { name: "notes/long.txt", compress: true });
console.log(entry.encoding); // gzip
console.log(entry.size < entry.originalSize!); // true
console.log((await new Response(await files.read(entry)).text()) === text); // true

const small = await files.put("hi", { name: "notes/small.txt", compress: true });
console.log(small.encoding); // undefined
console.log(await new Response(await files.read(small)).text()); // hi
```

What a compressed file means elsewhere:

- **Ranges.** `getRangeUnverified(entry.hash, …)` returns bytes of the gzip, not of the original, and there is no range read of the original. Store content you need ranges of without `compress`.
- **Share links.** `share(entry.hash, …)` links to the gzip bytes as stored. The link sends no `Content-Encoding`, so the reader receives gzip data. Give it a `fileName` ending `.gz` and `contentType: "application/gzip"`, or store without `compress` the files you share.
- **Other tools that read the bucket.** The object under the gzip's hash holds gzip data (`gunzip` restores it) and its key is the hash of the gzip. Only the entry record under `metadata/` knows the original's hash and size. Plain `get`, `getStream` and `getFile` of `entry.hash` give gzip bytes; use `files.read` for the original.
