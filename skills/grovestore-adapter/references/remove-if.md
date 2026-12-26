# Guard a delete with `removeIf`

Implement `listEntries` and `removeIf` together. Make the check and the delete one atomic step where the backend can. Write the comparison in the adapter because the package does not export its own.

## Check the condition

An absent blob is `"missing"`. For a present blob, `removeIf(hash, condition)` takes one of two conditions.

- `{ notWrittenAfter }` keeps a blob with a later `modifiedAt` and returns `{ status: "kept", reason: "newer" }`.
- `{ unchangedSince }` keeps the blob as `"changed"` unless `modifiedAt`, `etag` and `generation` all equal the blob's current identity.

Give each write a `generation` or `etag` if two writes can share a timestamp.

## Refresh a held blob

A caller's `put` or `putStream` may pass `refresh: true` in `options`. A backend with `removeIf` should then make a held blob's write time current, or document that its puts always do.
