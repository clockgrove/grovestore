# Profiles and platform identities

Install the [storage SDK](../adapters.md) for your store and the additional optional peer below. GroveStore loads the extra package only for these answers. A missing package fails `unsupported` with its name, version range and install command.

| Scheme | What to return from `resolve` | SDK credential source | Additional install |
| --- | --- | --- | --- |
| `s3` | `{ kind: "profile", profile: "development" }` | Named AWS profile, such as a signed-in IAM Identity Center profile | `npm install @aws-sdk/credential-provider-ini@^3.974.2` |
| `s3` | `{ kind: "identity" }` | AWS default credential provider chain | `npm install @aws-sdk/credential-provider-node@^3.973.2` |
| `az` | `{ kind: "identity" }` | Azure `DefaultAzureCredential` | `npm install @azure/identity@^4.14.1` |
| `gs` | `{ kind: "identity" }` | Google Application Default Credentials | `npm install google-auth-library@^11.4.1` |
| `vercel-blob` | `{ kind: "identity" }` | Vercel OIDC token (`VERCEL_OIDC_TOKEN`) | none; `@vercel/blob` reads it |

Return these answers only for stores you trust to use the selected identity. The SDK can consult local settings, environment variables or the platform's identity service. For a named profile, replace `development` with the name you signed in to.

`describe()` reports the answer's `kind` as `auth`, a public identity label and the SDK's expiry as an `expiresAt` Date when available. The description omits the token. Supply a non-secret `identity` label if you need a stable display name. Otherwise the label can be a caller ARN, profile name, access key ID, service account email or the provider's name. Azure uses `DefaultAzureCredential` when no label is supplied.

If the service reports expiry during `put(bytes)`, the adapter can renew the credential through the SDK and retry the same bytes once. On `s3`, `az` and `gs`, the same rule applies to each step of a resumable `putFile`. If the service refuses a platform token, the adapter renews it and retries just that step once. If renewal fails or the new credential also expires, `expired` explains how to restore the credential. For example, sign in again to the named AWS profile or restore the platform identity. An already consumed `putStream` body cannot be replayed. To retry that upload, open a new stream.
