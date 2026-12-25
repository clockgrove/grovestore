# StoreDescription

| Export | Kind | What it is |
| --- | --- | --- |
| `STORE_OPERATIONS` | constant | `["put", "get", "has", "list", "remove", "share", "upload"]` |

Types: `AuthKind`, `LearnedBy`, `OperationReport`, `OperationState`, `StoreDescription`, `StoreOperation`, `Versioning`.

```ts
import type { AuthKind, OperationReport, StoreOperation, Versioning } from "@clockgrove/grovestore";

interface StoreDescription {
  uri: string; // without username or password
  scheme: string; // "file", "https", "s3", ...
  identity: string; // who the store acts as: "anonymous", an OS user, an access key id or caller ARN
  expiresAt?: Date; // credential expiry when reported
  auth: AuthKind; // "none" | "local" | "bearer" | "basic" | "key" | "accountKey" | "serviceAccount" | "sas" | "profile" | "identity"
  operations: Record<StoreOperation, OperationReport>; // { state, learnedBy, maxExpiresInS?, resumes?, removesParts? } for each operation
  versioning?: Versioning; // "on" | "off" | "unknown", when the adapter reports it
  readonly?: boolean; // true on the view from `store.readonly()`
}
```

`state` is `allowed`, `denied`, `unsupported` or `unknown`. `learnedBy` is `adapter`, `probe` or `credential`. What each means and how the store learns them: [Concepts](../concepts/describe.md).
