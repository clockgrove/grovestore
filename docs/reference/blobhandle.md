# BlobHandle

Types: `BlobHandle`, `ReadonlyBlobHandle`.

`store.blob(hash)` returns a handle for one blob and makes no request. Every read is checked against the hash and fails `hash_mismatch` when the bytes differ. Each method takes `{ signal }`.

| Member | Result |
| --- | --- |
| `hash` | the hash, in its 64 lowercase hex form |
| `bytes()` | a `Uint8Array`, as `get` does |
| `text()` | the bytes decoded as UTF-8 |
| `json<T>()` | the bytes parsed as JSON, as `T` |
| `blob()` | a `Blob` holding the bytes |
| `stream(options?)` | a web `ReadableStream<Uint8Array>`, as `getStream` does |
| `file(path, options?)` | nothing; the verified blob is at `path`, as `getFile` does |
| `stat()` | a [`BlobStat`](blobstat.md) |
| `exists()` | `true` or `false`, as `has` does |
| `share(options)`, `remove()` | as the store's `share` and `remove`; present only when the store has them |

`text()` fails `invalid_input` with `details.reason` `"not_utf8"` ("The blob is not valid UTF-8 text") and `json()` with `details.reason` `"not_json"` ("The blob is not valid JSON") when the bytes do not decode or parse. The check comes after the hash check, so a corrupted blob fails `hash_mismatch`.
