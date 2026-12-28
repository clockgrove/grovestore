# StoreError

| Export | Kind | What it is |
| --- | --- | --- |
| `StoreError` | class | The error every store call throws |
| `isStoreError` | function | `true` when a value is a `StoreError` |
| `STORE_ERROR_KINDS` | constant | Every `StoreErrorKind`, in a fixed order |

Types: `StoreErrorKind`.

```ts
import type { StoreErrorKind } from "@clockgrove/grovestore";

declare class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly details: Record<string, unknown>;
  constructor(
    kind: StoreErrorKind,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown },
  );
}
```

Every failure of a store call is a `StoreError`, except an abort: a call whose `signal` aborted rejects with `signal.reason`, never a `StoreError`. By default that is a `DOMException` named `AbortError`; `AbortSignal.timeout(ms)` gives one named `TimeoutError`. Tell them apart with `signal.aborted` or `error === signal.reason`, or with `isStoreError(error)`.

Its `name` is `"StoreError"`. `kind` is one of `invalid_input`, `unknown_scheme`, `not_found`, `hash_mismatch`, `unauthenticated`, `forbidden`, `unsupported`, `unavailable`, `credential_failed` and `expired` ([when each occurs](../concepts/errors.md)). `cause` holds the underlying error when there is one.

`details` fields you can rely on:

| Kind or source | `details` |
| --- | --- |
| `hash_mismatch` on a read | `hash`, `actual` |
| `hash_mismatch` on a write stream | `hash`, `actual`, `size`, `actualSize` |
| `unknown_scheme` | `scheme`, `schemes` (the schemes available) |
| `credential_failed` | For an invalid `expiresAt`, `store`, `operation` and `identity`. For a source exception or a wrong credential kind, `source` (the source's name). A wrong kind also gives `kind` and `accepts`. |
| `unavailable` from an idle request | `timeoutMs` (on `s3`, `az`, `gs` and `https`) |
| `https` adapter | `status`, `url` |
| `unavailable` from a refused redirect | `status` (the redirect status), `url` (the blob URL), `location` (the refused target, without credentials, query or fragment) |
| `unsupported` from `get` over `maxGetBytes` | `operation` (`"get"`), `hash`, `maxGetBytes` |
| `s3` adapter, from an S3 answer | `store`, `operation`, `identity`, `status`, `code`; sometimes `mayBeAbsent` |
| `s3` adapter, about its credential | `store`, `operation`, `identity`; `accepts` when none was found |
| `az`, `gs` or `s3` without its SDK | `packages` (`{ name, version }[]`), `install` (the npm command) |
| `text()` or `json()` on bad bytes | `reason`: `"not_utf8"` or `"not_json"` |
| `withStoreFaults` | `injected: true`, `operation` |
