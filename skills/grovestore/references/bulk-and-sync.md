# Many files at once, and two stores in step

The four bulk calls take any iterable or async iterable (`hasMany` and `removeMany` take `store.list()` and `store.listEntries()` as they are; `putFiles` takes file paths and `getFiles` takes `{ hash, path }`) and yield `{ input, ok: true, value }` or `{ input, ok: false, error }` in completion order, so check `ok` and match by `input`. They run `concurrency` calls at once (default 8) and pull inputs only as slots free, so memory stays flat (`syncStores` is not one of them: it holds every source entry and hash while it plans). `stopOnError: true` stops at the first failure and rejects with it; `signal` aborts the running calls and rejects with `signal.reason`. `runMany(inputs, work)` runs your own per-input work the same way.

## Keep two stores in step

`syncStores(source, target)` copies the blobs and named-file entries the target lacks (a file is skipped when `target.has(hash)`); it stores every file before any entry, so an interrupted call leaves no entry without its file and a second call finishes. `mirror: true` (default false) also removes target entries and blobs the source lacks, and fails `invalid_input` on an empty source unless `allowEmptySource: true`. Before copying any blobs, `syncStores` checks the names and recorded content types of entries the target lacks. If a name breaks a target rule or a recorded type falls outside the target’s `types`, the whole call rejects with `RuleError`. If the name exceeds the target’s length limit, it rejects with `invalid_input` and `details.reason` set to `"too_long"`.

When copying a blob, the target’s content checks see its recorded type as `claimedType`. For compressed files, checks see the unpacked original and sync writes the stored gzip. If entries share a hash, sync tries distinct claims in entry ID order until one passes all the rules. A check can refuse a claim by returning false or throwing. It writes the blob once and keeps each entry’s own type.

`dryRun: true` performs the same checks and rejects on the same errors. On success it returns the plan without changing the target.
