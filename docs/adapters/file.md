# file: a local folder

`file:///srv/media` keeps each blob at `/srv/media/sha256/<hash>`, as raw bytes.

| Aspect | Behavior |
| --- | --- |
| Operations | `put`, `get`, `has`, `list`, `remove`. `share` and `uploadLink` are absent. |
| Writes | Write a temporary file in `<root>/sha256`, flush it to disk, then rename it onto the key. A blob already present is read and checked: a good one stays and its write time becomes now, a damaged one is replaced, so `refresh: true` changes nothing here. On Windows, when another program holds the blob open (the rename is refused), an intact stored blob counts as written without its write time renewed, and a damaged one fails `unavailable` with `details.inUse`. |
| Streams | Native. `putStream` renames its temporary file onto the key only after the stream ends cleanly and removes it on any failure. `getStream` opens the file first, so an absent blob fails `not_found` before a stream is returned. |
| Leftovers | Each write removes files named `.<hash>.<uuid>.tmp` directly in `<root>/sha256` whose modification time is over 1 hour old, at most once every 5 minutes per opened store. These are left by a killed writer. A running write refreshes its file's modification time every 5 minutes, so a slow upload is kept, in any process. Age is read against the local clock, so a network folder whose clock is over an hour off can misjudge it. |
| Range reads | `getRangeUnverified` reads the file from `offset`. An absent blob fails `not_found` before a stream is returned. |
| `stat` | The file's size and modification time, the same write time `listEntries` gives. `listEntries` also gives each blob's `size`. |
| `list` | One directory pass over `<root>/sha256` that keeps the names that are 64-character hashes, sorts them and yields them in ascending order. It stats nothing; `listEntries` stats each blob as it yields it. With `after`, it keeps only the names greater than `after`. An absent folder lists nothing. |
| `remove` | `true` when a file was removed, `false` when there was none. On Windows, a file another program holds open is retried for about 175 ms, then fails `unavailable` with `details.inUse`. |
| Resumes | None: `describe()` reports no `resumes` on `put`, and `putFile` with `resume` or `onResumeToken` fails `unsupported`. |
| Identity | The OS user name. `auth` is `local`. It asks no credential source. |
| `describe()` | Probes `<root>/sha256`, or the nearest existing folder above it: read access for `get`, `has` and `list`, write access for `put` and `remove`, all `learnedBy: "probe"`. A read-only folder reports `put` as `denied`, and so does a root that is not a folder. |
| Errors | A missing file is `not_found`; `EACCES` or `EPERM` is `forbidden` when the folder refuses the access; on Windows a refused rename or delete (`EPERM`, `EACCES`, `EBUSY`) in a writable folder is `unavailable` with `details.inUse`, elsewhere `EPERM` or `EACCES` is `forbidden` and `EBUSY` falls under anything else; anything else is `unavailable` with `details.code`. A write into a folder that cannot exist is `unavailable`. |
| URI | A `file` URI that names no local path fails `invalid_input`. On Linux and macOS that includes a host other than `localhost`; on Windows a host names a UNC share (`file://server/share` is `\\server\share`). |

The folder is created on the first write. `list` reads the whole folder to yield the first hash in order, so the time to the first hash grows with the folder, and it holds the names after `after` while it sorts them: about 230 bytes each. `node scripts/list-memory.ts` measures this on 200,000 blobs (Node v26.15.0, Linux x64, AMD EPYC 9V74, local disk). `list` made no stat calls, gave the first hash after 463 ms and all of them in 548 ms, with a peak heap 45 MiB above the baseline. `listEntries` made one stat before its first entry (612 ms) and 200,000 in all, taking 6.2 s, with a peak of 47 MiB. `list` after the median hash gave its first hash after 425 ms, with a peak of 32 MiB.

Build URIs from paths with `pathToFileURL(path).href` from `node:url`, which handles Windows drive letters and characters that need escaping.
