# Store call events

Types: `StoreCallEnd`, `StoreCallEvent`, `StoreCallOperation`, `StoreCallStart`, `StoreObserver`.

With an `observer` option the store calls it, synchronously, twice for each call: a `start` event and an `end` event. What the observer throws or returns is ignored, and without one the store is not wrapped and no event is built. A handle call reports the store method it runs (`text()` is `get`).

| Field | Phases | Meaning |
| --- | --- | --- |
| `phase` | both | `"start"` or `"end"` |
| `id` | both | pairs a call's `start` with its `end` |
| `operation` | both | the store method (`StoreCallOperation`; `abandonUpload` is one) |
| `scheme` | both | the store's scheme |
| `hash` | both | the call's hash, when it has one; on a successful `put` or `putFile` end, the stored hash |
| `bytes` | `end` | blob bytes moved; `0` for `has`, `stat`, `describe`, listings, `remove`, `share`, `uploadLink` and a failed call that is not a stream |
| `durationMs` | `end` | milliseconds from start to end |
| `outcome` | `end` | `"ok"`, `"failed"` or `"cancelled"` |
| `errorKind` | `end` | the `StoreErrorKind` when a `StoreError` failed the call |

A streamed read (`getStream`, `getRangeUnverified`) ends when its stream ends, fails or is cancelled; a listing ends when iteration completes, fails or is returned early. An event never holds a URI, credential, signed URL, error message or bytes. Recipes: [trace each call](../recipes/trace-each-call-with-opentelemetry.md) and [keep an audit log](../recipes/keep-an-append-only-audit-log.md).
