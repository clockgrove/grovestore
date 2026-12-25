# runStoreSuite

| Export | Kind | What it is |
| --- | --- | --- |
| `runStoreSuite` | function | Runs the conformance checks against an adapter |

Types: `StoreSuiteCheck`, `StoreSuiteOptions`, `StoreSuiteReport`.

```ts
import type { StoreSuiteOptions, StoreSuiteReport } from "@clockgrove/grovestore";

declare function runStoreSuite(options: StoreSuiteOptions): Promise<StoreSuiteReport>;
```

| Option | Type | Effect |
| --- | --- | --- |
| `adapter` | `StoreAdapter` | the adapter under test, registered alone |
| `uri` | `string` | a store the suite may write to when the adapter takes writes |
| `place` | `(hash: string, bytes: Uint8Array) => Promise<void>` | writes raw bytes under a hash past the store: seeds a read-only store and plants wrong bytes |
| `credentialSources` | `CredentialSource[]` | sources for an adapter that needs a credential |
| `fetch` | `typeof fetch` | the HTTP client the adapter gets |

The report is `{ passed, checks, skipped }`: `passed` is `true` when no check failed, `checks` holds each check's `{ name, status, error? }` with `status` `passed`, `failed` or `skipped` (a skipped check's `error` gives the reason), and `skipped` lists the skipped checks' names in run order. The suite also checks that `stat` gives each stored blob's size, that `stat` of an absent blob fails `not_found`, and that `listEntries` sizes, where given, are right. It also checks cancellation: an aborted signal rejects with its reason, an aborted `putStream` leaves nothing, an aborted `getStream` or list ends, and an aborted `getFile` leaves the target untouched. The checks and an example: [Prove an adapter](../adapters/prove-an-adapter.md).
