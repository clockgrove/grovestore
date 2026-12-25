# Streaming and memory

| Method | Takes or gives | Memory |
| --- | --- | --- |
| `put` | a `Uint8Array`, returns its hash | the whole blob |
| `get` | a hash, returns a `Uint8Array` | the whole blob |
| `putFile` | a file path, returns its hash | flat on writable built-ins |
| `getFile` | a hash and a target path | flat on all built-ins |
| `putStream` | a hash, a web `ReadableStream` and its size | flat on writable built-ins |
| `getStream` | a hash, returns a web `ReadableStream` | flat on all built-ins |
| `getRangeUnverified` | a hash and a byte range, returns a web `ReadableStream` | flat on all built-ins |
| `files.read` | an entry or id, returns the original bytes as a stream | flat on all built-ins |
| `files.zip` | names or hashes, returns one ZIP as a stream | flat; one blob open |
| `files.unzip` | a `Blob` holding a ZIP, stores each file | flat given a file-backed `Blob` |

`file`, `memory`, `az`, `gs` and `s3` stream reads and writes natively, and `https` streams reads. An adapter without its own `putStream` or `getStream` holds a whole blob in memory while the store streams it.

`putStream` needs the hash before the bytes arrive. Use it when the hash is already known, such as a client that sends it with an upload. When it is not, use `putFile` (it hashes the file first) or `put`. A stream you pass to `putStream` is read once.
