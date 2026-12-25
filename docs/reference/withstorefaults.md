# withStoreFaults

| Export | Kind | What it is |
| --- | --- | --- |
| `withStoreFaults` | function | Wraps an adapter so chosen calls fail with a chosen error kind |

Types: `FaultCall`.

```ts
import type { FaultCall, StoreAdapter, StoreErrorKind } from "@clockgrove/grovestore";

declare function withStoreFaults(
  adapter: StoreAdapter,
  inject: (call: FaultCall) => StoreErrorKind | undefined,
): StoreAdapter;
```

Before each call, the wrapper calls `inject({ operation, hash? })`. `operation` is `open`, `describe`, `put`, `get`, `has`, `list`, `remove`, `share` or `upload`; `put` covers the backend's `put` and `putStream`, and `get` covers `get`, `getStream` and `getRange`. When `inject` returns a kind, the call throws a `StoreError` of that kind with `details.injected: true`. For `hash_mismatch` on `get`, it returns altered bytes instead, so the store's own check raises the error. Example: [Test your error handling](../recipes/test-your-error-handling.md).
