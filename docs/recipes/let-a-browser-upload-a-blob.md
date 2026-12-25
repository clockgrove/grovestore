# Let a browser upload a blob

On an `s3` store, `uploadLink` gives a browser a link to `PUT` one blob straight to the bucket, so the bytes never pass through your server. The app is told the file's hash and size, makes the link, and sends it to the page. When the page reports it finished, the app reads the blob with a verified read and removes it on `hash_mismatch`, because a service might not enforce the SHA-256 (see [what each service enforces](../concepts/upload-links.md)). The bucket's CORS rules must allow `PUT` from the page's origin with the headers `if-none-match` and `x-amz-checksum-sha256` (and `cache-control` on a store with `cacheControl=immutable`). This program plays the browser with `fetch`:

```ts
import { createHash } from "node:crypto";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [fromEnvironment] },
);
if (!store.uploadLink) throw new Error("this store offers no upload links");

// The page tells the app the file's hash and size; here they come from the bytes the page will send.
const bytes = new TextEncoder().encode("a recording made in the browser");
const hash = createHash("sha256").update(bytes).digest("hex");
const link = await store.uploadLink(hash, { size: bytes.byteLength, expiresInS: 900 });

// In the page, `link` arrives as JSON and `file` is the chosen File. Send exactly `link.headers`;
// the browser sets Content-Length itself, and it must equal `size`:
//   const response = await fetch(link.url, { method: link.method, headers: link.headers, body: file });
const first = await fetch(link.url, { method: link.method, headers: link.headers, body: bytes });
console.log(first.status); // 200

const second = await fetch(link.url, { method: link.method, headers: link.headers, body: bytes });
console.log(second.status); // 412

async function confirm(hash: string): Promise<number> {
  try {
    return (await store.get(hash)).byteLength;
  } catch (error) {
    if (isStoreError(error) && error.kind === "hash_mismatch") await store.remove?.(hash);
    throw error;
  }
}
console.log(await confirm(hash)); // 31
```

The second upload fails because the key is held: a link never overwrites. A blob of another size, or other bytes where the service checks the SHA-256, is refused the same way. `get` holds the whole blob in memory; for a large blob, drain `await store.getStream(hash)` instead, which errors `hash_mismatch` at its end. Until `confirm` returns, keep your record of the upload pending. `stat(hash)` is a cheap check that the blob is present and its size is right, but it does not check the bytes.

To apply rules to this flow, wrap the store with `withRules` and serve it, or `openFiles` over it, with `serveStore` and an `uploadSecret`: `POST <name>?upload` checks the claimed size, type and name before signing the link, and `POST <name>?complete` checks the bytes and runs your `checks` before the file entry is written. See [Direct uploads under rules](../reference/rules.md#direct-uploads-under-rules).

On `az` and `gs` stores `store.uploadLink` is absent and `describe()` reports `upload` as `unsupported`: [why](../adapters/azure-and-google-cloud.md#upload-links). Receive the bytes in your app and call `putStream`, or use an `s3` store.
