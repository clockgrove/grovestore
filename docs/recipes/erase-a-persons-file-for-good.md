# Erase a person's file for good

Erase every entry stored under a person's file name, then name what still holds the bytes. The steps, the checks and what each store can promise are on the [erasure](../erasure.md) page; this program is its steps 2 to 4 for one name. `keepWrittenWithinMs: 0` is safe only when no `put` of the same bytes can be in flight ([step 3](../erasure.md#steps)).

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);
await files.put("ana's scan, first draft", { name: "ana/scan.pdf" });
await files.put("ana's scan", { name: "ana/scan.pdf" });
await files.put("ana's scan", { name: "team/scan.pdf" }); // the same bytes under another name

const left = new Set<string>();
for (const entry of await Array.fromAsync(files.byName("ana/scan.pdf"))) {
  const { fileDeleted } = await files.erase(entry.id, { keepWrittenWithinMs: 0 });
  if (!fileDeleted) left.add(entry.hash);
}
for (const hash of left) {
  const users = await Array.fromAsync(files.withHash(hash));
  console.log(users.map((ref) => ref.name)); // [ 'team/scan.pdf' ]
}
```

A hash left here is [shared bytes](../erasure.md#shared-bytes): erase those entries too to erase it for everyone. Then close upload links, check the reads fail and look outside the store, as the page's steps 6 to 8 say.
