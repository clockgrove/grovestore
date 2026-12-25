# Progress

Types: `ProgressCallback`, `TransferProgress`.

`put`, `putStream`, `putFile`, `getStream`, `getFile`, `blob(hash).stream()` and `blob(hash).file()` take an optional `onProgress: ProgressCallback`, a function of `TransferProgress`, which is `{ bytes, total?, skipped? }`. The read methods take `ReadOptions`, which is `CallOptions & { onProgress? }`.

- `bytes` never goes down and never passes `total`. A call that succeeds ends with one last call where `bytes` equals `total` equals the blob's size; an empty blob gets `{ bytes: 0, total: 0 }`. A failed or aborted call gets no last call.
- `total` is on every call of `putStream`, `putFile` and `put` of bytes, a string, an `ArrayBuffer` or a `Blob`. `put` of a stream has no `total` while it reads the stream into its temporary file (`bytes` is what it read so far); the last call gives it. `getStream` and `getFile` give `total` only on the last call.
- When a backend restarts a write (a retried part), `bytes` holds until the retry passes it. A `getFile` that resumes a broken body carries on from the byte it had reached.
- `skipped: true` on the last call of a put means the store already held the blob and wrote nothing (a small blob may have been sent before the store said so); that call has `bytes` and `total` equal to the size. `memory` writes a held blob again, so it reports a real transfer. `file`, `s3`, `az` and `gs` report `skipped` for a held blob, unless `refresh` makes them write it again.
- Calls come at most one per 100 ms, plus the first and the last, so a large blob makes about ten a second at most.
- The callback runs inside the transfer, so keep it quick. A callback that throws, or returns a promise that rejects, has its error dropped: the transfer goes on and ends as it would have, and that callback is not called again for that call. The returned value is never awaited.
