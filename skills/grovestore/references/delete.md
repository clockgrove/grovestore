# Delete safely

Delete the record first, then check that no other record uses the hash, then call `remove`. An upload of the same bytes whose record is not saved yet is invisible to that check. Where that can happen, hold one lock around "store the bytes and save the record" and the same lock around the delete, or leave deletion to a cleanup job.

For named files, `files.erase(id, { keepWrittenWithinMs: 0 })` skips the age check even if the store clock runs ahead. It checks listed markers directly and keeps rewrites the store can detect. Stop concurrent writes of the same bytes before using zero.

On an R2 binding, a stopped Worker can leave a removal marker that blocks writes of the same bytes. With names, iterate `files.sweep({ delete: true })` after `keepWrittenWithinMs` to clear it. Without names, avoid a general deleting sweep because it can remove blobs used by hash. Stop all writes and removals for the key, including sweeps. Once the original removal cannot resume, check `env.BUCKET.head(key)` for `grovestore-removing` custom metadata equal to `"1"` at `<prefix>/sha256/<hash>`. Only then call `env.BUCKET.delete(key)` before releasing the lock. The binding's unconditional delete takes any replacement written between the check and the delete.

In a cleanup job that sweeps unreferenced blobs, an upload can land between the listing and the delete. Use `removeMany` with a `notWrittenAfter` condition, which keeps a blob written after the cutoff:

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore, removeMany } from "@clockgrove/grovestore";
import type { StoreEntry } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const kept = await store.put("still referenced");
const orphan = await store.put("orphan");
await store.put("abandoned");
const referenced = new Set([kept]); // from the app's database

const graceMs = 0; // in production, longer than the slowest upload: a day, say
const cutoff = Date.now() - graceMs;
await new Promise((resolve) => setTimeout(resolve, 50));
// An upload reuses the orphan before its record is saved; refresh makes its write time current.
await store.put("orphan", { refresh: true });

if (!store.listEntries || !store.removeIf) throw new Error(`${store.uri} cannot be swept`);
async function* unreferenced(entries: AsyncIterable<StoreEntry>) {
  for await (const { hash } of entries) if (!referenced.has(hash)) yield hash;
}

const removed: string[] = [];
for await (const result of removeMany(store, unreferenced(store.listEntries()), {
  condition: { notWrittenAfter: cutoff },
})) {
  if (!result.ok) throw result.error;
  if (result.value.status === "removed") removed.push(result.input as string);
}
console.log(removed.length, removed.includes(orphan)); // 1 false
console.log(await store.has(kept)); // true
```

A sweep over many blobs can stop and carry on: `list({ after })` and `listEntries({ after })` yield only hashes greater than `after` (64 lowercase hex), in ascending order, so keep the last hash handled and pass it back. Check `(await store.describe()).operations.list.resumes` first; without it `after` rejects `unsupported`, and a bad `after` rejects `invalid_input`. The `file`, `s3`, `az` and `gs` stores resume; `vercel-blob` does not.

Store with `store.put(source, { refresh: true })` (also on `putStream` and `putFile`) when the bytes may already be held: a held blob's write time becomes current, so a sweep with an earlier cutoff keeps it. Without `refresh`, S3, R2, Azure and Google Cloud Storage leave the first write time, and an upload can reuse an old orphan just before the sweep deletes it; a `file` or `memory` store always makes it current. `refresh` adds a version on a versioned bucket. It does not close the gap between `removeIf`'s check and its delete, so keep the lock or the second check where that matters.
