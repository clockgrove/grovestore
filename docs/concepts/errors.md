# Errors

Every failure is a `StoreError` (an abort is not: see [Cancellation and timeouts](cancellation-and-timeouts.md)) with a `kind`, a `message`, a `details` object and, when there is one, a `cause`. Branch on `kind`, never on `message`.

| Kind | When |
| --- | --- |
| `invalid_input` | a URI the adapter refuses, a hash that is not 64 lowercase hex, or bytes, a stream, a size or a local path that cannot be used |
| `unknown_scheme` | no adapter serves the URI's scheme |
| `not_found` | the store has no blob with that hash |
| `hash_mismatch` | the bytes read or written do not match the hash (or, for a write, the size) |
| `unauthenticated` | the store needs a credential that no source gave, or rejected the one it got |
| `forbidden` | the store refuses this caller the operation |
| `unsupported` | the store does not offer the operation, or a needed package is not installed |
| `unavailable` | the store could not be used or reached; any non-`StoreError` an adapter throws becomes this, with the original as `cause` |
| `credential_failed` | a source threw or returned an unsupported credential kind, or the credential has an invalid `expiresAt`. For an invalid date, `details` contains `store`, `operation` and `identity`. |
| `expired` | a credential or session token has lapsed |

```ts
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // not_found
  console.log(error.details.hash); // 0000000000000000000000000000000000000000000000000000000000000000
}
```

`STORE_ERROR_KINDS` lists every kind, for exhaustive handling.
