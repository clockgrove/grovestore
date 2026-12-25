# Sweep blobs no record uses

Remove the blobs your records no longer name, without racing an upload. `listEntries()` goes straight into an async generator that drops every referenced hash, and `removeMany` removes the rest several at a time. The `notWrittenAfter` condition keeps any blob written after the cutoff, so an upload that lands between the listing and the delete survives. Each result says whether the blob was removed or kept.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openBlobStore, removeMany } from "@clockgrove/grovestore";
import type { StoreEntry } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const store = await openBlobStore(pathToFileURL(dir).href);
if (!store.listEntries || !store.removeIf) throw new Error(`${store.uri} cannot be swept`);

const kept = await store.put("still referenced");
const orphan = await store.put("orphan");
await store.put("abandoned");
const referenced = new Set([kept]); // from the app's database

const graceMs = 0; // in production, longer than the slowest upload: a day, say
const cutoff = Date.now() - graceMs;
await new Promise((resolve) => setTimeout(resolve, 50));
// An upload reuses the orphan before its record is saved; refresh makes its write time current.
await store.put("orphan", { refresh: true });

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

A failed removal comes back as a result with `ok: false` and does not stop the sweep; pass `stopOnError: true` to stop at the first one. To cap a sweep's time, pass `signal: AbortSignal.timeout(ms)`.
