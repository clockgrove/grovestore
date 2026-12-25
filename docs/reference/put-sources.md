# Put sources

Types: `PutSource`, `PutSourceOptions`.

`put` takes a `PutSource`: a `string` (stored as its UTF-8 bytes), a `Uint8Array`, an `ArrayBuffer`, a `Blob` or `File`, or a web `ReadableStream<Uint8Array>` whose length and hash are not known yet. It returns only the hash; `store.blob(hash).stat()` gives the size. `put(bytes: Uint8Array, options?: PutOptions)` works as before. `PutSourceOptions` is `{ maxSize?, tempDir?, refresh?, onProgress?, signal? }`.

- `maxSize` applies to every source: a source longer than it fails `invalid_input` with `details.maxSize` and "The source is longer than maxSize", and nothing is stored. It is a whole number of bytes. A stream is cancelled as soon as it passes the cap.
- A `Blob` or `File` is hashed from `blob.stream()` and sent from it again, so it is not held in memory.
- On Node a stream waits in a temporary file `.<uuid>.tmp` in `tempDir` (default `os.tmpdir()`) while it is hashed, then is sent the way `putFile` does, so memory stays flat; a custom backend with only `put` receives one buffer. The call needs up to the stream's size free in `tempDir` until it settles (a file store needs the same again in its own folder). Nothing appears under a key unless the write succeeded, and the temporary file is removed whether the call succeeds, fails or is aborted. An aborted call rejects with the signal's reason. A `tempDir` that is bad fails `invalid_input`; a temporary file that cannot be written fails `unavailable` with `details.code` (`"ENOSPC"` when the disk is full).
- Through the core entry (below) there is no file system, so `put` of a stream fails `unsupported` with `details.operation` `"put"` before it reads the stream, rather than hold it in memory. Pass bytes or a `Blob`, or call `putStream` when the hash and size are known.

See [Store a stream whose hash is not known yet](../recipes/store-a-stream-whose-hash-is-not-known-yet.md).
