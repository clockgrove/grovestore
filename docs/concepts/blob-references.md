# Blob references

A blob reference is a small JSON object that lets one tool or agent hand a blob to another. For example: `{"hash":"sha256:<64 lowercase hex>","size":1234,"contentType":"image/png","store":"s3://my-bucket/media?region=us-east-1"}`.

| Field | Holds |
| --- | --- |
| `hash` | The blob's hash, written `sha256:<hex>` with 64 lowercase hex characters. |
| `size` | The byte count, a non-negative safe integer. |
| `contentType` | A media type. The store keeps none, so the sender supplies it from its own record. |
| `store` | The URI of the store that holds the blob: the sender's `store.uri`. |

All four fields are required. A receiver ignores fields it does not know.

A reference never carries a credential. GroveStore already drops a username and password from `store.uri`; do not put a key, token, signed query or share link in any field. Each side opens the store with its own [credential sources](credential-sources.md).

A reference grants nothing (see [A hash is not permission](a-hash-is-not-permission.md)). The receiver decides which stores it may open and checks `store` against that list before opening it. It reads `hash` with [`parseHash`](../reference/parsehash.md), and it checks the size it gets against `size`.

For the steps on both sides, see [Pass a blob between tools](../recipes/pass-a-blob-between-tools.md).
