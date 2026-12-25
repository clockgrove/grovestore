# Resumable uploads

`putFile` takes `PutFileOptions`, which is `PutOptions & { onResumeToken?, resume?, partSize? }`, on a store whose `describe().operations.put.resumes` is `true` (`memory`, `s3`, `az` and `gs`). It sends the file in parts that the store keeps until the call completes.

- `onResumeToken(token)` is called once with a token before any part is sent. The token is a small JSON string `{ v, store, hash, size, partSize, id }` with the store's public URI and no credential. A callback that throws or rejects is ignored.
- `resume: token` continues that upload of the same file, in this process or a later one. The store reads the file, checks the parts it holds against it and sends only the missing ones. A token of another store, or one that is not a token, fails `invalid_input` with `details.reason` `"token"`.
- `partSize` is the bytes of each part of a new upload, a positive safe integer, default 8 MiB; the store raises it to its smallest part and to fit its most parts, and a file that needs parts over the largest fails `invalid_input`. A resume uses the part size in the token.
- A call that is aborted or fails keeps its parts, so aborting the `signal` pauses the upload. The blob appears under its hash only when the parts are joined at the end.
- A file that changed since the upload began fails `hash_mismatch` with `details.reason` `"changed"` and stores nothing under the hash. A stored part whose size or checksum differs from the file's part is not reused: it is sent again. A resume of a blob already stored resolves its hash. A resume of an upload the store no longer has fails `not_found` where the store can tell (`s3`); on `gs` and `az`, which cannot tell it from an upload with no part stored yet, it sends every part again.
- `onProgress` counts the parts already stored as sent, and a resumed upload of a held blob reports `skipped`.
- `abandonUpload(token, options?)` removes an upload's stored parts and resolves whether it did. It resolves `false` without a call where `describe().operations.put.removesParts` is `false`: `az` cannot remove uncommitted blocks. `file` and `https` stores do not resume uploads.

[Carry a large upload on after a crash](../recipes/carry-a-large-upload-on-after-a-crash.md) is the whole flow.
