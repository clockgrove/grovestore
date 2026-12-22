import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { CredentialSource } from "../src/blob-store.ts";
import { azAdapter } from "../src/blob-store-az.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { type Azurite, startAzurite } from "./helpers/azurite.ts";

let azurite: Azurite;
before(
  async () => {
    azurite = await startAzurite();
  },
  { timeout: 90_000 },
);
after(() => azurite?.stop());

test("the store suite passes the az adapter over the wire against Azurite", async () => {
  const { account, accountKey, endpoint, service } = azurite;
  const container = service.getContainerClient("suite");
  await container.create();
  const key: CredentialSource = {
    name: "azurite-key",
    resolve: async () => ({ kind: "accountKey", accountKey }),
  };
  const report = await runStoreSuite({
    adapter: azAdapter,
    uri: `az://${account}/suite/media?endpoint=${encodeURIComponent(endpoint)}`,
    credentialSources: [key],
    place: async (hash, bytes) => {
      await container.getBlockBlobClient(`media/sha256/${hash}`).uploadData(bytes);
    },
  });
  assert.equal(report.passed, true, JSON.stringify(report.checks, null, 2));
  assert.deepEqual(report.skipped, ["put unsupported", "upload link"]);
});
