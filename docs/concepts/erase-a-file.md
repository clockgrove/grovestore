# Erase a file

`erase` keeps a file written in the last day unless you tell it otherwise. It always removes the entry, but deletes the file only when no other entry uses it and the file was not written within `keepWrittenWithinMs` (default 86 400 000, one day). To erase at once, pass `keepWrittenWithinMs: 0`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);

const entry = await files.put("fresh", { name: "tmp/a.txt" });
console.log((await files.erase(entry.id)).fileDeleted); // false

const other = await files.put("gone", { name: "tmp/b.txt" });
console.log((await files.erase(other.id, { keepWrittenWithinMs: 0 })).fileDeleted); // true
console.log(await store.has(other.hash)); // false
```

The delay is there so that a concurrent `put` of the same file cannot lose it: the put may have stored the file but not yet its entry, and a delete in that gap would leave an entry without a file. Use `0` only when no write of the same file can be in flight. Calling `erase` again after an interruption finishes the work. To remove every readable copy, including versions, soft delete and links, see [Erase a file for good](../erasure.md).
