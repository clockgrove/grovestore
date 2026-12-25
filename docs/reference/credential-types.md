# Credential types

| Export | Kind | What it is |
| --- | --- | --- |
| `SDK_PACKAGES` | constant | Optional SDK packages and version ranges by scheme and credential kind |

Types: `CredentialAnswer`, `CredentialKind`, `CredentialRequest`, `CredentialSource`.

```ts
import type { CredentialKind, StoreOperation } from "@clockgrove/grovestore";

interface CredentialSource {
  readonly name: string; // named in credential_failed errors
  resolve(request: CredentialRequest): Promise<CredentialAnswer | undefined>; // undefined: ask the next source
}

interface CredentialRequest {
  scheme: string;
  uri: string; // without credentials
  accepts: CredentialKind[]; // "bearer" | "basic" | "key" | "accountKey" | "serviceAccount" | "sas" | "profile" | "identity", in the adapter's order of preference
  operations: StoreOperation[]; // what the adapter will use the credential for
}

type CredentialAnswer =
  | {
      kind: "bearer";
      token: string;
      identity?: string;
      expiresAt?: Date;
      operations?: StoreOperation[];
    }
  | {
      kind: "basic";
      username: string;
      password: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "profile";
      profile: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "identity";
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "key";
      id: string;
      secret: string;
      sessionToken?: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "accountKey";
      accountKey: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "serviceAccount";
      projectId: string;
      clientEmail: string;
      privateKey: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "sas";
      token: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    };
```

How sources are asked and what each field does: [Concepts](../concepts/credential-sources.md).

For `s3`, `az` and `gs`, `SDK_PACKAGES[scheme].base` lists the packages needed to open a store. Each entry has a package `name` and a `version` expressed as a caret range. The `identity` property on each scheme and `SDK_PACKAGES.s3.profile` each give one additional package in the same format for that credential kind. See [storage SDK installs](../adapters.md) and [credential SDK installs](../concepts/profiles-and-platform-identities.md).
