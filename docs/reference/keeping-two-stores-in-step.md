# Keeping two stores in step

| Export | Kind | What it is |
| --- | --- | --- |
| `syncStores` | function | Copies one store's blobs and named files to another, and with `mirror` removes what the source lacks |

Types: `SyncOptions`, `SyncPlan`, `SyncResult`.

```ts
declare function syncStores(
  source: BlobStore,
  target: BlobStore,
  options?: SyncOptions,
): Promise<SyncResult>;

interface SyncOptions extends CallOptions {
  mirror?: boolean; // remove target entries and files the source lacks; default false
  allowEmptySource?: boolean; // let mirror run when the source holds no entries and no files; default false
  dryRun?: boolean; // return the plan without changing the target; default false
  concurrency?: number; // default DEFAULT_BULK_CONCURRENCY (8)
}

interface SyncPlan {
  copyFiles: string[]; // hashes
  copyEntries: string[]; // ids
  removeEntries: string[]; // ids
  removeFiles: string[]; // hashes
}

interface SyncResult {
  plan: SyncPlan; // each list is sorted
  dryRun: boolean;
}
```

`syncStores` makes `target` hold what `source` holds. The files are every blob `source.list()` yields plus every hash a named-file entry of the source uses, so a store used only by hash syncs its blobs. A file is skipped when `target.has(hash)` is true: blobs are content addressed, so nothing is guessed from size or ETag. A file is copied as a verified stream.

When the source keeps records, each entry is copied with its id, `storedAt`, name, content type, metadata and expiry. An id the target already holds is not rewritten. A source with entries and a target without records fails `unsupported` with `details.operation` `"files"` before any write; a source with neither records nor `list` fails `unsupported` with `details.operation` `"list"`.

`mirror: true` also removes the target entries whose id the source lacks, as `FileStore.remove` does, and the target blobs the source lacks that no remaining target entry uses. Where the target has `removeIf`, a blob goes with `removeIf(hash, { notWrittenAfter })` set to the start of the call, so a blob written during the call stays; otherwise it goes with `remove`. `mirror` needs the target's `list` and a remove, else it fails `unsupported`. When the source holds no entries and no files, `mirror` fails `invalid_input` with `details.option` `"allowEmptySource"` before any change, unless you pass `allowEmptySource: true`.

Before copying any blobs, `syncStores` checks the names and recorded content types of entries the target lacks. If a name breaks a target rule or a recorded type falls outside the target’s `types`, the whole call rejects with `RuleError`. If the name exceeds the target’s length limit, it rejects with `invalid_input` and `details.reason` set to `"too_long"`.

When copying a blob, the target’s content checks see its recorded type as `claimedType`. For compressed files, checks see the unpacked original. Sync applies `maxSize` to the stored gzip and copies it unchanged. If entries share a hash, sync tries distinct claims in entry ID order until one passes all the rules. A check can refuse a claim by returning false or throwing. If all claims fail, an operational error such as a scanner outage takes precedence over a rule refusal. On success, sync writes the blob once and keeps each entry’s own type.

`dryRun: true` performs the same checks and rejects on the same errors. On success it returns the plan without changing the target.

The call stores all files before any entry, then writes the entries, then removes entries for `mirror`, then removes files. An interrupted call leaves no entry without its file. Call it again: it plans only what is left and finishes. See [Two stores in step](../concepts/two-stores-in-step.md).
