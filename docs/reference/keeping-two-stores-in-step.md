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

Before copying any blobs, `syncStores` checks each entry the target lacks, even when the target already has its bytes. If the recorded type falls outside the target’s `types`, sync reads the first bytes of the original file (unpacking gzip as needed). As on a write, a detected type that contradicts the recorded type takes its place for the rule check. If the resulting type is still outside `types`, or `matchType: true` forbids the contradiction, the whole call rejects with `RuleError` and rule `type`. A name that breaks a target rule also causes a `RuleError`. If the name exceeds the target’s length limit, it rejects with `invalid_input` and `details.reason` set to `"too_long"`.

When copying a blob, the target’s content checks see its recorded type as `claimedType`. For compressed files, checks see the unpacked original. Sync applies `maxSize` to the stored gzip and copies it unchanged. With `matchType: true`, every new entry must agree with its bytes. When the target already holds the blob, sync checks the original bytes from the source before publishing any entries. If entries share a hash, sync tries distinct claims in entry ID order until one passes all the rules. A check can refuse a claim by returning false or throwing. If all claims fail, an operational error such as a scanner outage takes precedence over a rule refusal. On success, sync writes the blob once and keeps each entry’s own type.

`dryRun: true` performs the same checks as planning a copy. An allowed recorded type needs no read during planning, so a contradiction in that case can surface during transfer or, for a blob the target already holds, when sync checks `matchType` before publishing entries. On success it returns the plan without changing the target.

The call stores all files before any entry, then writes the entries, then removes entries for `mirror`, then removes files. An interrupted call leaves no entry without its file. Call it again: it plans only what is left and finishes. See [Two stores in step](../concepts/two-stores-in-step.md).
