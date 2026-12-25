# Read an uploaded ZIP in as files

`files.unzip` stores each file of a ZIP under its path, after checking the whole directory. Pass a `Blob`: on Node, `openAsBlob(path)` from `node:fs` reads from disk as needed, so memory stays flat for a large upload. `maxEntries` (default 10000, counting folder entries as well as files) and `maxBytes` (default 1 GiB of unpacked bytes) bound what an archive may hold, and a path that climbs refuses the whole archive. Files stored before a failure found while unpacking stay, so give each upload its own `prefix`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("hello", { name: "greeting.txt" });
const archive = await new Response(files.zip(["greeting.txt"])).blob();
// With an upload on disk: const archive = await openAsBlob(path) from "node:fs".

const entries = await files.unzip(archive, {
  prefix: "uploads/42/",
  maxBytes: 10_000_000,
  compress: true,
});
console.log(entries.map((entry) => entry.name).join()); // uploads/42/greeting.txt
console.log(await new Response(await files.read(entries[0])).text()); // hello
```
