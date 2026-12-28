import assert from "node:assert/strict";
import { sha256Hex } from "../src/sha256.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { azAdapter } from "../src/blob-store-az.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { countedUploads, liveAzTests } from "./helpers/live-az.ts";
import { type Azurite, startAzurite } from "./helpers/azurite.ts";

let azurite: Azurite;
before(
  async () => {
    azurite = await startAzurite();
  },
  { timeout: 90_000 },
);
after(() => azurite?.stop());

async function prepare(sub: string) {
  const { account, accountKey, endpoint, service } = azurite;
  const container = service.getContainerClient(sub);
  await container.create();
  const key: CredentialSource = {
    name: "azurite-key",
    resolve: async () => ({ kind: "accountKey", accountKey }),
  };
  return {
    uri: `az://${account}/${sub}/media?endpoint=${encodeURIComponent(endpoint)}`,
    source: key,
    accountKey,
    place: async (hash: string, bytes: Uint8Array) => {
      await container.getBlockBlobClient(`media/sha256/${hash}`).uploadData(bytes);
    },
  };
}

liveAzTests("Azurite", false, prepare);

test("Azurite stores an empty resumable file without staging blocks", async () => {
  const { uri, source, accountKey } = await prepare("empty");
  const { open, staged } = countedUploads(uri, source, accountKey);
  const reader = await new StoreRegistry({ builtIns: false })
    .registerAdapter(azAdapter)
    .registerCredentialSource(source)
    .open(uri);
  const dir = await tempDir("azurite-empty");
  try {
    const emptyPath = join(dir, "empty.bin");
    await writeFile(emptyPath, new Uint8Array(0));
    const emptyHash = sha256Hex(new Uint8Array(0));
    assert.equal(await (await open()).putFile(emptyPath, { onResumeToken: () => {} }), emptyHash);
    assert.equal(staged.length, 0);
    assert.deepEqual(await reader.get(emptyHash), new Uint8Array(0));
  } finally {
    await cleanup(dir);
  }
});
