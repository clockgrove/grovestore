# ReadonlyBlobStore

Types: `ReadonlyBlobStore`.

`store.readonly()` returns a frozen `ReadonlyBlobStore` that can only read: `uri`, `describe`, `get`, `has`, `stat`, `getStream`, `getRangeUnverified?`, `getFile`, `list?`, `listEntries?`, `blob(hash)` and `readonly()` (itself). Its `blob(hash)` gives a `ReadonlyBlobHandle`, a `BlobHandle` without `share` and `remove`. `put`, `putStream`, `putFile`, `remove`, `removeIf`, `share` and `uploadLink` are absent, in the types and at run time, so code handed the view cannot write. Its `describe()` adds `readonly: true` and reports `put`, `remove`, `share` and `upload` as `{ state: "unsupported", learnedBy: "adapter" }`.

`getRangeUnverified`, `list`, `remove`, `share` and `uploadLink` exist only when the adapter offers them. `getRangeUnverified` is on every built-in adapter and returns bytes that are not checked against the hash. Check for the specific method before calling. The operations in `describe()` report permissions for groups of methods.
