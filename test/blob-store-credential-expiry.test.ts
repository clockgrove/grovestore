import assert from "node:assert/strict";
import { test } from "node:test";
import { openBlobStore } from "../src/blob-store.ts";
import { googleAccount } from "./helpers/store-fixture.ts";

for (const [uri, answer] of [
  ["s3://bucket", { kind: "key", id: "test", secret: "unused" }],
  ["gs://my-bucket", googleAccount()],
  ["az://account/container", { kind: "accountKey", accountKey: "dGVzdA==" }],
  ["az://account/container", { kind: "sas", token: "sig=unused" }],
  ["vercel-blob://abc123", { kind: "bearer", token: "vercel_blob_rw_abc123_unused" }],
] as const) {
  const open = (options: { expiresAt?: Date }) =>
    openBlobStore(uri, {
      credentialSources: [{ name: "test", resolve: async () => ({ ...answer, ...options }) }],
    });

  test(`${answer.kind} rejects an invalid credential expiry at open`, async () => {
    await assert.rejects(open({ expiresAt: new Date(Number.NaN) }), {
      kind: "credential_failed",
      details: { operation: "open" },
    });
  });

  test(`${answer.kind} treats an omitted credential expiry as no stated end`, async () => {
    const store = await open({});
    if (answer.kind === "key") {
      // S3 describe queries the bucket. Signing an upload link is local.
      assert.ok(store.uploadLink);
      const link = await store.uploadLink("0".repeat(64), { size: 1, expiresInS: 60 });
      assert.equal(link.expiresInS, 60);
      assert.equal(link.limitedBy, undefined);
    } else {
      assert.equal((await store.describe()).expiresAt, undefined);
    }
  });
}
