# Prove an adapter

`runStoreSuite` runs the conformance checks against an adapter and reports each one. It needs no test framework, so it fits any runner.

```ts
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileAdapter, runStoreSuite } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "blobs-"));
const report = await runStoreSuite({
  adapter: fileAdapter,
  uri: pathToFileURL(root).href,
  // Writes raw bytes under a hash, past the store, so the suite can plant wrong bytes.
  place: async (hash, bytes) => {
    await mkdir(join(root, "sha256"), { recursive: true });
    await writeFile(join(root, "sha256", hash), bytes);
  },
});
console.log(report.passed); // true
console.log(report.checks.length); // 27
console.log(report.skipped.join(", ")); // put unsupported, share, upload link
```

The suite needs a `uri` it may write to when the adapter takes writes. Give `place` for a read-only store (the suite cannot seed it otherwise) and to let the suite check `hash_mismatch` with planted bytes. The suite checks `listEntries` and `removeIf` even when `list` and `remove` are absent. With `removeIf` alone it checks both cutoff outcomes. For [guarded removal](../reference/guarded-removal.md), `place` must overwrite an existing blob even when the bytes match; without `place` the suite removes the blob and stores it again. The suite stores about 1,000 small blobs and one of 12 MiB. At the end it removes what it stored, if the store can remove. A check that needs something the store lacks is `skipped`, with the reason in its `error`. The checks:

| Check | Proves |
| --- | --- |
| `describe` | identity, auth and every operation's state are valid; optional methods match their reported states |
| `absent` | `has` is `false` and `get` fails `not_found` for an absent hash |
| `round trip` | 0 B, 1 B and 1 MiB blobs read back the same; `put` is idempotent |
| `invalid hash` | a malformed hash fails `invalid_input` |
| `put unsupported` | a store without writes fails `put` with `unsupported` (skipped when it takes writes) |
| `wrong bytes` | planted wrong bytes fail `get` with `hash_mismatch` (needs `place`) |
| `stat` | `stat` gives each stored blob's size, and fails `not_found` for an absent blob. Where `listEntries` gives a `size`, it is right |
| `list` | `list` yields what was stored, as 64-character hashes. When available, `listEntries` gives each a modification time |
| `long list` | `list` and `listEntries` yield all of 1,001 blobs, so more than one page |
| `resume list` | with 3 blobs stored, `list` and `listEntries` are strictly ascending, `after` the middle hash yields exactly the later ones in order, `after` the highest yields nothing, and `after: "not-a-hash"` fails `invalid_input` (skipped unless `describe()` reports `operations.list.resumes`) |
| `remove` | `remove` answers `true`, then `false`, and the blob is gone. When available, `removeIf` respects a cutoff, keeps a rewrite (needs `listEntries`) and deletes an unchanged blob |
| `put stream` | `putStream` stores 0 B, 1 B and 1 MiB blobs |
| `stream mismatch` | wrong bytes or a wrong size fail `hash_mismatch` and leave the key empty or unchanged |
| `upload in progress` | a 12 MiB blob is absent until its upload ends, then reads back the same |
| `broken upload` | a source that breaks part-way fails `invalid_input` and leaves nothing under the key |
| `put unhashed` | `put` of a stream stores 0 B and 1 MiB streams under their hash; a stream that breaks, passes `maxSize` or is aborted leaves nothing under the key and no temporary file |
| `share` | a shared link reads back the exact bytes; an absent hash fails `not_found`; an `expiresInS` of 0, or above `maxExpiresInS`, fails `invalid_input` ; an unknown option and `disposition: "download"` fail `invalid_input`; when the store takes the options, a link made with a content type, a file name and `attachment` answers with those headers (skipped when the store offers no `share`) |
| `upload link` | a link stores the exact bytes; a body of another size is refused and leaves nothing; a second upload through a link is refused; an `expiresInS` of 0, or above `maxExpiresInS`, or a negative `size` fails `invalid_input` (skipped when the store offers no `uploadLink`). The suite's `fetch` option also serves upload links |
| `get stream` | `getStream` returns the bytes, fails `not_found` when absent, and errors on planted wrong bytes |
| `range` | `getRangeUnverified` returns slices, to-end, past-end and empty ranges, fails `not_found` when absent and `invalid_input` for a bad range, and returns planted wrong bytes unverified (skipped when the store offers no range read) |
| `files` | `putFile` and `getFile` round-trip; a mismatch leaves no file and no temporary file |
| `abort before the call` | every method called with an already aborted signal rejects with its reason |
| `abort put stream` | an aborted `putStream` rejects with the reason and leaves nothing under the key |
| `abort get stream` | an aborted `getStream` errors its stream with the reason |
| `abort list` | an aborted `list` or `listEntries` ends with the reason |
| `abort get file` | an aborted `getFile` rejects with the reason and leaves the target path and its folder untouched |
| `every error kind` | with `withStoreFaults`, every error kind injected on `open`, `describe`, `get`, `has` and `put` reaches the caller as that kind |

To test how your app handles failures, see [Test your error handling](../recipes/test-your-error-handling.md), which uses `withStoreFaults`.
