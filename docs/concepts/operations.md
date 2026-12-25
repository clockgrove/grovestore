# Operations

Every store has the same methods. Which of them work depends on the store.

- **Always present:** `describe`, `blob`, `readonly`, `put`, `get`, `has`, `stat`, `putStream`, `getStream`, `putFile` and `getFile`. On a store that takes no writes (`https`), the write methods fail `unsupported`.
- **Present only when the adapter offers them:** `getRangeUnverified`, `list`, `remove`, `share` and `uploadLink`. Check before you call: `if (store.list) { ... }`. Every built-in adapter offers `getRangeUnverified`; a custom adapter offers it by implementing `getRange`. The `s3`, `az` and `gs` adapters offer `share`; `file`, `memory` and `https` do not.
- **Short forms:** `put` takes a string, bytes, an `ArrayBuffer`, a `Blob` or a stream; `store.blob(hash)` reads a blob as `bytes()`, `text()`, `json()`, `blob()`, `stream()` or `file(path)`. `store.readonly()` gives a view that has no write methods, for code that should only read ([reference](../reference/readonlyblobstore.md)).
