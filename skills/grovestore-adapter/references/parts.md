# Resumable uploads with `parts`

Implement `parts` to make `putFile` resumable and add `abandonUpload`. The object has these fields and methods.

`{ minPartBytes, maxPartBytes, maxParts, removesParts, begin, listParts, sendPart, complete, abandon }`

Set the part size limits and maximum part count. Declare whether the backend removes parts on abandonment.

## Start or resume

- `begin(hash, size)` returns an upload id. Keep credentials out of it because it goes in the caller's token.
- `listParts` returns records shaped like `{ number, size, sha256?, md5? }`. Number parts from 1. Give only checksums you can verify, in lowercase hex.
- If you know the upload is gone, throw `not_found` from `listParts`. If you cannot tell which parts are present, return none so every part is sent again.

## Send and publish

- `sendPart` stores `{ number, bytes, sha256, md5 }`, replacing any part with that number.
- `complete` joins parts 1 to n. Only then may the blob become visible. Resolve with `"held"` if the blob was already there.

## Abandon

`abandon` removes the parts. If the backend cannot remove them, set `removesParts: false` and return `false` from `abandon`.
