# Credential sources

A store asks your credential sources how to authenticate. A source can supply credentials directly or select a vendor SDK to resolve them. Only a `profile` or `identity` answer opts in to SDK credential discovery.

A source is a `name` and a `resolve(request)` function:

- `request` carries the store's `scheme` and `uri` (without credentials), `accepts` (the credential kinds the adapter can use, in its order of preference) and `operations` (what the adapter means to do with it).
- `resolve` returns one answer, or `undefined` to pass to the next source:
  - `{ kind: "bearer", token, identity?, expiresAt?, operations? }` (also the read-write token for Vercel Blob)
  - `{ kind: "basic", username, password, identity?, operations? }`
  - `{ kind: "accountKey", accountKey, expiresAt?, identity?, operations? }` for Azure
  - `{ kind: "serviceAccount", projectId, clientEmail, privateKey, expiresAt?, identity?, operations? }` for GCS
  - `{ kind: "sas", token, expiresAt?, identity?, operations? }` for Azure
  - `{ kind: "profile", profile, identity?, operations? }` for S3
  - `{ kind: "identity", identity?, operations? }` for S3, Azure, GCS or Vercel Blob
  - `{ kind: "key", id, secret, sessionToken?, expiresAt?, identity?, operations? }`

Sources are asked in the order you list them, and the first answer wins.

- An answer whose `kind` is not in `accepts` fails `credential_failed`.
- A `StoreError` a source throws reaches the caller unchanged; throw one of kind `unauthenticated`, `forbidden` or `credential_failed` to stop the search.
- Anything else a source throws becomes `credential_failed`, naming the source, with the thrown value as `cause`.
- `operations` in an answer tells `describe()` which operations the credential permits (see [Scoped keys](../recipes/show-what-a-scoped-key-permits.md)).
- Omit `expiresAt` to state no expiry. S3, Google Cloud Storage, Azure and Vercel Blob reject an invalid `Date` at open with `credential_failed`. Reopen an `az` or `gs` store with a fresh credential when its `accountKey`, `serviceAccount` or `sas` answer expires. The `s3` adapter asks its sources for a fresh key once the held one lapses.

What no answer means is up to the adapter. `az`, `gs`, `s3` and `vercel-blob` fail `unauthenticated` when they open; `https` never asks and never sends a credential; `file` and `memory` never ask.
