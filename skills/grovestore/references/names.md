# Files with names

Use plain hashes when your own records hold the hash. Use `openFiles(store)` when a file needs a name, content type, metadata or expiry kept with it.

Backends without `records` fail with `unsupported`. These include `https`, a public `vercel-blob` store and third-party adapters lacking `records`.

## Save and find entries

For a dated file, pass `expiresAt` as a `Date` from the Unix epoch through `5188-04-22T11:04:28.414Z` inclusive. Dates outside this range fail with `invalid_input`. Omit `expiresAt` for a file that never expires.

`put` returns an entry with its own `id` and `hash`. Saving a name again adds an entry and never replaces one. Use `get` with the id for a particular save.

`byName`, `find({ prefix })`, `find({ pattern })` and `withHash` return every match as an async iterable. Pages load as you read. Use `for await` and `break` when you have enough, or `Array.fromAsync` to collect all matches.

### When to use `latest(name)`

Only `latest(name)` chooses among saves. It goes by write time to the millisecond across machines' clocks.

Avoid it when several writers save under one name or you need a particular save. Keep the `id` that `put` returned, or iterate `byName` and read each by id.

## Name length limits

A name is at most 900 encoded characters. Shorter key or path limits can lower that ceiling. Keep prefixes short and folders shallow when names are long.

- On `s3`, `az` and `gs`, subtract 109 and the length of `<prefix>/metadata/` from 1024.
- On `file`, start with the platform's longest path (4095 bytes on Linux, 1023 on macOS). Subtract 116 and the length of `<folder>/metadata`. On macOS, follow links if that gives a longer path.
- On `file`, subtract up to 40 more when the name's last part is shorter than 41 characters.

### Diagnose `too_long`

`put` refuses a longer name before it stores the file. It throws `invalid_input` with `details.reason` set to `too_long`.

- `details.maxLength` gives the limit for that name in that store.
- A part over 240 encoded characters gives `details.maxPartLength` (240) instead.

## Compression and verified reads

`put(source, { compress: true })` stores a gzip only when it is strictly smaller. Compressing a stream needs a file system.

When `entry.encoding === "gzip"`, `hash` and `size` describe the gzip. `originalHash` and `originalSize` describe the original.

Read the original with `files.read(entry)`. The stream fails with `hash_mismatch` at the end on a mismatch.

`getRangeUnverified`, `share`, `get` and other tools on `entry.hash` see gzip bytes. Store without `compress` what you range-read or share.

## ZIP archives

- `files.zip(items)` streams names (`"a/b.txt"`, `{ name, path? }`) or `{ hash, path? }` as one ZIP. Pass a list even for one name (`files.zip(["report.pdf"])`). A bare string or a non-iterable value throws `invalid_input` immediately.
- ZIP paths must fit file name limits. Both methods accept `A: summary.txt` and refuse paths such as `C:/x`, `C:../x` and `../x` with `climbs`.
- `files.unzip(blob, { prefix, maxEntries, maxBytes, compress })` stores each file and returns the entries. It refuses a path that climbs with `invalid_input` (`details.reason`). Pass a `Blob` (`openAsBlob(path)` on Node). `unzip` needs a file system.

## Erase a file

`erase(id)` deletes the file only when no other entry uses it and it was not written within `keepWrittenWithinMs` (default one day). With `erase(id, { keepWrittenWithinMs: 0 })`, even a future write time does not delay deletion. A live marker or a rewrite detected by `removeIf` still keeps the file. Stop writes of the same bytes first.

For permanent erasure of a person's file, follow [Erase a file for good](https://github.com/clockgrove/grovestore/blob/main/docs/erasure.md). It covers versions, soft delete, locks, upload and share links, shared bytes and fresh files.

### Finish an interrupted removal

Call `remove`, `erase` or `removeName` again to finish an interrupted removal.

A failed `put` can leave a marker with no entry. A removal that stops after deleting the entry and is never retried can leave both a marker and its `metadata/removing/` record. The marker protects the file from sweeps and `erase`.

### Sweep unused files and stale markers

`sweep` reports by default and deletes only with `delete: true`. A file stored with plain `store.put` has no entry, so a delete sweep removes it unless its hash is in `keep`.

On S3, R2 and Vercel Blob, `sweep({ delete: true })` finishes listing blobs and markers in the requested range before deleting anything. It holds one candidate per finding in memory. Use `from` and `before` to limit the range. An incomplete page without a usable continuation fails with `unavailable`.

On an R2 binding, a stopped removal can leave a marker in the blob's place. After `keepWrittenWithinMs`, iterate `files.sweep()` to see it as `unused` with `removalMarker: true`. Iterate again with `delete: true` to clear it. Allow time for the original removal to finish and avoid overlapping deleting sweeps. A replacement after the last check can be lost. For blobs used only by hash, see [Delete safely](delete.md).

Use `sweep({ checkMarkers: true })` to find markers with no entry. Add `delete: true` to remove them. Leave this check off by default because it costs one entry read per marker older than `keepWrittenWithinMs`.

For costs and limits, see [Files with names](https://github.com/clockgrove/grovestore/blob/main/docs/concepts/files-with-names.md).

## Import originals from a bucket or folder

Use `files.importOriginals({ prefix })` on `file`, `s3`, `az` or `gs`. Other backends and a `withRules` store fail with `unsupported`. For `withRules`, import on the store inside.

S3, Google Cloud Storage and Azure imports skip empty objects whose keys end in `/`. Azure also skips blobs with `hdi_isfolder` metadata set to `true`. These folder markers produce no finding, even in a dry run. Ordinary empty files are imported.

Keys count from the bucket root. The import skips the store's own areas. It reads each object once to hash it, copies it inside the store without uploading and makes an entry named after its key. It leaves the original alone.

### Read findings and retry

One bad key does not stop the import. It yields a finding for each key it processes.

- `planned` with `dryRun: true`
- `imported` on success
- `skipped` when an earlier run finished it
- `changed` when the original changed meanwhile
- `failed` with its `error`

Run again to retry `changed` and `failed`.

### Before deleting originals

Check each entry by reading `store.blob(entry.hash)` before deleting an original yourself. Warn that once the originals are gone the files are no longer at their old keys. They live under `sha256/<hash>` and are read by name through `openFiles`.

See [Bring in a bucket's files by name](https://github.com/clockgrove/grovestore/blob/main/docs/recipes/bring-in-a-buckets-files-by-name.md).
