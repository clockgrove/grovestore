# Progress, deadlines and resumed uploads

## Progress

`put`, `putStream`, `putFile`, `getStream`, `getFile`, `blob(hash).stream()` and `blob(hash).file()` take `onProgress(progress)`, given `{ bytes, total?, skipped? }`. Calls come at most one per 100 ms plus the first and last; a successful call ends with `bytes` equal to `total`. `skipped: true` on a put's last call means the store held the blob already. Keep the callback quick: a callback that throws or rejects has its error dropped and is not called again for that call.

## Cancel and time out

Every method takes a trailing `{ signal }` (`putStream(hash, stream, { size, signal })`, `share(hash, { expiresInS, signal })`, `uploadLink(hash, { size, expiresInS, signal })`). Pass `AbortSignal.timeout(ms)` for a deadline, or an `AbortController`'s signal to cancel. An aborted call rejects with `signal.reason` as given, never a `StoreError`: tell them apart with `signal.aborted` or `isStoreError(error)`. An aborted write leaves nothing under the key; an aborted `getFile` leaves the target untouched; an aborted `getStream` or list ends with the reason. A request that moves no bytes for `idleTimeoutMs` (default `DEFAULT_IDLE_TIMEOUT_MS`, 30 s; set on `openBlobStore` or `StoreRegistry`) fails `unavailable` with `details.timeoutMs`. A transfer that keeps moving bytes is never cut off. `maxGetBytes` (on `openBlobStore` or `StoreRegistry`; a positive safe integer, default no limit) makes `get` fail `unsupported` with `details.operation`, `details.hash` and `details.maxGetBytes` for a larger blob; `getStream`, `getFile` and `getRangeUnverified` are not limited. An `https` store follows up to 20 redirects itself and only to `https` URLs; any other scheme fails `unavailable` with `details.status`, `details.url` and `details.location`. Blocking internal or private addresses stays the caller's job: pass a `fetch` that refuses them.

## Carry a large upload on after a crash

On a store whose `describe().operations.put.resumes` is `true` (`s3`, `az`, `gs`, `memory`), `putFile(path, { onResumeToken })` sends the file in parts and calls `onResumeToken(token)` once, before the first part. Save the token (a small JSON string, no credential). A call that is aborted or fails keeps its parts, so aborting the `signal` pauses. Continue, in this or a later process, with `putFile(path, { resume: token })`: the parts held are checked against the file and only the missing ones are sent. `partSize` (default 8 MiB) sets a new upload's part size; the store raises it to fit.

- A file that changed fails `hash_mismatch` with `details.reason` `"changed"` and stores nothing. A blob already stored resolves its hash. An upload the store dropped fails `not_found` on `s3`: start again without `resume`; on `gs` and `az` the resume sends every part again. A token that is not one of this store's fails `invalid_input` with `details.reason` `"token"`.
- `abandonUpload(token)` removes the parts and resolves whether it did (`false` on `az`, which drops them after a week). It exists only on such a store.
- `file` and `https` do not resume: `resume` and `onResumeToken` fail `unsupported`.
