# Blobs and hashes

A blob is a run of bytes. Its key is its hash: the lowercase SHA-256 hex of the bytes, 64 characters. Three things follow:

- The same bytes are always the same blob. Storing them twice returns the same hash and stores nothing new.
- A blob never changes. New content is a new blob with a new hash.
- A reader can check what it got. GroveStore does this on every read (see [Integrity](integrity.md)).

Every method that takes a hash refuses one that is not 64 lowercase hex characters with `invalid_input`, before any I/O.

Other tools often write a hash as `sha256:<hex>`. [`parseHash`](../reference/parsehash.md) reads those forms and returns the 64-character form the store takes.
