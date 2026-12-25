# openBlobStore

| Export | Kind | What it is |
| --- | --- | --- |
| `openBlobStore` | function | Opens a store by URI with the built-in adapters plus any you pass |
| `DEFAULT_IDLE_TIMEOUT_MS` | constant | `30000`: how long a request may move no bytes before it fails |

Types: `OpenBlobStoreOptions`.

```ts
import type { BlobStore, OpenBlobStoreOptions } from "@clockgrove/grovestore";

declare function openBlobStore(uri: string, options?: OpenBlobStoreOptions): Promise<BlobStore>;
```

Builds a registry with the built-in adapters, adds the options and opens `uri`.

| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `adapters` | `StoreAdapter[]` | none | Registered after the built-ins; one with a built-in's scheme replaces it |
| `credentialSources` | `CredentialSource[]` | none | Asked in this order; the first answer wins |
| `fetch` | `typeof fetch` | global `fetch` | The HTTP client adapters use (`https` does) |
| `idleTimeoutMs` | `number` | `30000` | How long a request may send and receive no bytes; a positive finite number ([timeouts](../concepts/cancellation-and-timeouts.md)) |
| `maxGetBytes` | `number` | no limit | The largest blob `get` reads into memory; a positive safe integer ([limits](../concepts/limiting-get-size.md)) |
| `observer` | `StoreObserver` | none | Told when each call on the store starts and ends ([events](store-call-events.md)) |

Fails `invalid_input` when `uri` cannot be parsed or its adapter refuses it, `unknown_scheme` when no adapter serves its scheme, and with whatever the adapter's `open` raises (an `s3` store fails `unsupported` without its SDK and `unauthenticated` without a credential).
