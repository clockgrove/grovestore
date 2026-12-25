# BlobStat

Types: `BlobStat`, `WriteIdentity`.

`stat(hash)` returns `{ size, modifiedAt? }`. `size` is the blob's length in bytes. `modifiedAt` is Unix milliseconds at the store's precision, the same unit as `WriteIdentity.modifiedAt`; it is absent when the store has no write time to give. An absent blob fails `not_found`.

The built-in stores answer from metadata and read nothing: `file` from the file's size and modification time, `s3` from a HEAD (`ContentLength`, `LastModified`), `az` from the blob's properties, `gs` from the object's metadata, `memory` from the blob it holds and its write time, and `https` from a HEAD (`Content-Length`, and `Last-Modified` when the host sends it). An `https` host that sends no `Content-Length` makes `stat` fail `unsupported`. A custom adapter without `stat` still answers: the store reads the blob through the verified stream and counts its bytes, with no `modifiedAt`, so it costs a full read. `stat` is not an operation in `describe()`; a call to an adapter's `stat` counts as `has` for what the store learns.
