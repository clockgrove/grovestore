# Integrity

GroveStore hashes every read and compares the result with the hash you asked for. On a difference you get `hash_mismatch` with `details.hash` (asked for) and `details.actual` (what came back). A damaged file, a tampering server or a faulty adapter never hands you wrong bytes.

- `get` and `getFile` fail and return nothing. `getFile` writes to a temporary file beside the target and moves it into place only after the hash checks out, so the target path is untouched on failure. `put` of a stream keeps its bytes in a temporary file while it hashes them; on failure or abort it leaves nothing under a key and no temporary file. `store.blob(hash).text()` and `.json()` check the hash first, then fail `invalid_input` when the bytes are not UTF-8 text or JSON.
- `getStream` hands out every chunk but the last, then errors `hash_mismatch` instead of ending. Treat a stream's bytes as good only once it ends cleanly.
- `getRangeUnverified` is the one read that is not checked: a part of a blob cannot be compared with the hash of the whole. Its bytes are as good as the store that sent them. To be sure of them, read the whole blob with `get`, `getStream` or `getFile`.
- When a `getFile` body breaks part-way and the store offers range reads, `getFile` asks for the rest from the byte it has and keeps writing the same temporary file. It still hashes every byte, so the file appears only when the whole blob matches.
- Writes are checked too. `putStream` takes the hash and size up front and fails `hash_mismatch` if the bytes differ, leaving nothing under the key.
