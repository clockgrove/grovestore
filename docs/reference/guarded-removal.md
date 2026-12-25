# Guarded removal

Types: `RemoveCondition`, `RemoveResult`.

Check for both `store.listEntries` and `store.removeIf` before use. They share the `list` and `remove` operations in `describe()` and `withStoreFaults`. Either method in a group makes that operation supported. A guarded deletion that succeeds teaches `remove` as `allowed`, a forbidden deletion teaches `denied`, and a kept result leaves the learned permission unchanged. The file, memory, S3, Azure, GCS and Vercel Blob adapters offer both. HTTPS offers neither.

Each `StoreEntry` is `{ hash, identity, size? }`; `size` is the blob's length in bytes, given by the `file`, `memory`, `s3`, `az` and `gs` stores and optional for custom adapters. Its `WriteIdentity` has a finite `modifiedAt` number in Unix milliseconds and may include opaque `etag` and `generation` strings. Keep the complete identity with its hash. Listing observes individual writes and does not take a snapshot of the store.

Pass exactly one `RemoveCondition` to `await store.removeIf(hash, condition)`:

- `{ notWrittenAfter: cutoff }` accepts a reported modification time at or before the finite Unix millisecond cutoff. A later time returns `{ status: "kept", reason: "newer" }`.
- `{ unchangedSince: entry.identity }` compares the time and all identity fields. A mismatch returns `{ status: "kept", reason: "changed" }`.

The other `RemoveResult` values are `{ status: "removed" }` for success and `{ status: "kept", reason: "missing" }` when the adapter finds no blob. Invalid hashes or malformed conditions raise `invalid_input`.

Only `refresh: true` asks for a refresh; any other value is ignored, as it was before `refresh` existed. It is off by default. With `{ refresh: true }`, a put of a blob the store already holds makes its write time current, so a `removeIf` sweep with an earlier `notWrittenAfter` cutoff keeps it and a guard taken earlier with `unchangedSince` sees it changed. An absent blob is written as usual. Pass it when storing a blob that may be an old orphan about to be swept. A `file` or `memory` store makes the write time current on every put, so `refresh` changes nothing there. On S3, R2, Azure, Google Cloud Storage and Vercel Blob a put without `refresh` leaves the write time of the first write. `refresh` is off by default because on a versioned bucket (S3, R2) and with Azure blob versioning it adds a version; [adapters](../adapters.md) says what each store does. It does not close the gap between `removeIf`'s own check and its delete.

**File** checks the modification time and, for identity comparisons, a generation derived from device, inode and nanosecond modification and change times. Checking and unlinking are separate. A concurrent write in that gap can be deleted.

**S3** uses `ListObjectsV2` for listing and for both guards to preserve fractional modification times. Guarded removal requires list permission as well as delete permission. The adapter requests the key as a prefix and matches the exact key. Directory buckets (`--x-s3`) require a slash-ended prefix, so a guard may scan the entire store.

The adapter sends `DeleteObject` with `If-Match` on the observed ETag. AWS S3 atomically checks the ETag and, for directory buckets, the observed modification time via `IfMatchLastModifiedTime`. A failed precondition (412) returns `kept` with reason `changed`. An unresolved conflict (409) raises `unavailable`. A same-ETag rewrite can escape detection within one timestamp tick (typically one second). On general-purpose buckets a same-ETag rewrite between the check and deletion can also escape detection. On R2 and other compatible endpoints the atomic guarantee depends on support for conditional deletion. The adapter never retries unconditionally. On a versioned bucket deletion adds a delete marker and leaves the earlier version restorable.
