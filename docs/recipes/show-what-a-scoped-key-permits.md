# Show what a scoped key permits

A credential answer can list the operations its key permits. `describe()` then reports each one as `allowed` or `denied` with `learnedBy: "credential"`, before any call is made. Use it to hide actions a read-only key cannot perform. Set `expiresAt` on a temporary key and the `s3` adapter asks the source again once it lapses.

```ts
import { openBlobStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const readOnlyKey: CredentialSource = {
  name: "read-only key",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return {
      kind: "key",
      id,
      secret,
      operations: ["get", "has", "list"],
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    };
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [readOnlyKey] },
);
const { operations } = await store.describe();
console.log(operations.get.state, operations.get.learnedBy); // allowed credential
console.log(operations.put.state, operations.put.learnedBy); // denied credential
```

The list describes the key; it does not enforce anything. The bucket's own permissions decide what a call can do, and a call's outcome updates `describe()`.
