# StoreRegistry

| Export | Kind | What it is |
| --- | --- | --- |
| `StoreRegistry` | class | A reusable set of adapters and credential sources that opens stores |

Types: `StoreRegistryOptions`.

A set of adapters and credential sources that opens many stores. `openBlobStore` builds a new one on each call.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StoreRegistry } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const none: CredentialSource = { name: "none", resolve: async () => undefined };

const registry = new StoreRegistry(); // the built-in adapters and the global fetch
registry.registerCredentialSource(none);
console.log(registry.schemes().join(" ")); // az file gs https memory s3 vercel-blob

const store = await registry.open(pathToFileURL(await mkdtemp(join(tmpdir(), "blobs-"))).href);
console.log((await store.describe()).scheme); // file
```

| Member | Effect |
| --- | --- |
| `new StoreRegistry(options?)` | `builtIns` (default `true`; `false` starts with no adapters), `fetch` (default global `fetch`), `idleTimeoutMs` (default `DEFAULT_IDLE_TIMEOUT_MS`) `maxGetBytes` (default no limit) and `observer` (default none) |
| `registerAdapter(adapter)` | adds an adapter, replacing one of the same scheme; returns the registry |
| `registerCredentialSource(source)` | adds a source, asked after those registered before; returns the registry |
| `schemes()` | the registered schemes, sorted |
| `open(uri)` | a `BlobStore`, with the same errors as `openBlobStore` |
