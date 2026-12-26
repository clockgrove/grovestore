# Trailing options and cancellation

Every method gets a trailing `options` with the caller's `signal`. Methods with other options receive them together.

- `putStream` gets `{ size, signal }`.
- `share` gets `{ expiresInS, signal }`, plus `contentType` and `contentDisposition` when you set `shareResponseHeaders`.
- `uploadLink` gets `{ size, expiresInS, signal }`.

## Stop work early

Pass `options.signal` to your client to stop work as soon as the caller aborts.

It is safe to ignore the signal. The store rejects an aborted call with the signal's reason and errors the stream that `source()` hands you. Commit only after the stream ends cleanly so an aborted write never becomes visible.
