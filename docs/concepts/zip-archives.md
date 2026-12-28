# ZIP archives

`files.zip(items)` returns a stream of one ZIP. An item is a name (the newest entry of that name, unpacked), `{ name, path? }`, or `{ hash, path? }`, whose `path` in the archive defaults to the hash and which works without records. One blob is open at a time, entries are deflated, ZIP64 is used when needed, and memory grows only with a small directory record per entry. A name with no entry errors the stream `not_found`.

Both methods accept literal names like `A: summary.txt` and refuse unsafe paths with `climbs`. A custom ZIP path must fit the file name limits. Only directory entries in an incoming ZIP may end in `/`.

`files.unzip(source, options?)` stores each file of a ZIP and resolves the entries in archive order. It needs random access, so pass a `Blob`; on Node `openAsBlob(path)` from `node:fs` keeps memory flat. Before anything is stored it checks the whole directory and every name, and it counts bytes as they unpack. A refusal is `invalid_input` with `details.reason`:

| `details.reason` | When |
| --- | --- |
| `climbs` | a path that is absolute, starts with a drive root (`C:/`) or drive-relative parent (`C:../`), or contains a backslash, NUL, or an empty, `.` or `..` part |
| `too_many_entries` | more entries than `maxEntries` (default 10000), folder entries included |
| `too_large` | declared or unpacked bytes past `maxBytes` (default 1 GiB, 1073741824) |
| `corrupt` | a damaged archive, or a file that unpacks to more than its declared size |
| `crc` | a file whose checksum does not match |

Encrypted entries and methods other than stored and deflate fail `unsupported`. Directory entries are skipped. Files stored before a failure found while unpacking (`too_large`, `corrupt`, `crc`) stay. Each file is stored from a stream, so `unzip` needs a file system.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("one", { name: "docs/a.txt" });
await files.put("two", { name: "docs/b.txt" });

const archive = await new Response(files.zip(["docs/a.txt", "docs/b.txt"])).blob();

const back = openFiles(await openBlobStore("memory:"));
const entries = await back.unzip(archive, { prefix: "restored/" });
console.log(entries.map((entry) => entry.name).join()); // restored/docs/a.txt,restored/docs/b.txt

try {
  await back.unzip(archive, { maxEntries: 1 });
} catch (error) {
  console.log((error as { details: { reason: string } }).details.reason); // too_many_entries
}
```
