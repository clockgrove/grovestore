import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { azAdapter } from "../src/blob-store-az.ts";
import {
  assertEraseLeavesNothing,
  assertShareExpires,
  livePrefix,
  liveSkip,
} from "./helpers/live.ts";
import { liveAzTests } from "./helpers/live-az.ts";

// A live Azure Blob container, named by AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONTAINER and
// AZURE_STORAGE_KEY. The release suite sets them; without them every test here skips. Each run writes
// only under its own prefix and removes it.
const VARIABLES = ["AZURE_STORAGE_ACCOUNT", "AZURE_STORAGE_CONTAINER", "AZURE_STORAGE_KEY"];
const skip = liveSkip(VARIABLES, "a live Azure Blob container");

const account = process.env.AZURE_STORAGE_ACCOUNT ?? "";
const container = process.env.AZURE_STORAGE_CONTAINER ?? "";
const prefix = livePrefix();

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const accountKey = process.env.AZURE_STORAGE_KEY;
    if (!accountKey) return undefined;
    return { kind: "accountKey", accountKey };
  },
};

const uriFor = (sub: string) => `az://${account}/${container}/${prefix}/${sub}`;

const openStore = (sub: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(azAdapter)
    .registerCredentialSource(fromEnvironment)
    .open(uriFor(sub));

let containerClient: ReturnType<BlobServiceClient["getContainerClient"]> | undefined;

before(() => {
  if (skip) return;
  const service = new BlobServiceClient(
    `https://${account}.blob.core.windows.net`,
    new StorageSharedKeyCredential(account, process.env.AZURE_STORAGE_KEY ?? ""),
  );
  containerClient = service.getContainerClient(container);
});

async function namesUnderPrefix(client: NonNullable<typeof containerClient>): Promise<string[]> {
  const names: string[] = [];
  for await (const blob of client.listBlobsFlat({ prefix: `${prefix}/` })) names.push(blob.name);
  return names;
}

// Runs after every test, passed or failed: deletes each blob under this run's prefix, then fails if
// any is still listed there.
after(async () => {
  const client = containerClient;
  if (!client) return;
  for (const name of await namesUnderPrefix(client)) {
    await client.deleteBlob(name, { deleteSnapshots: "include" });
  }
  const left = await namesUnderPrefix(client);
  assert.deepEqual(left, [], `blobs left under ${prefix}/ after cleanup`);
});

liveAzTests("Azure Blob", skip, async (sub) => ({
  uri: uriFor(sub),
  source: fromEnvironment,
  accountKey: process.env.AZURE_STORAGE_KEY ?? "",
  place: async (hash, bytes) => {
    assert.ok(containerClient);
    await containerClient.getBlockBlobClient(`${prefix}/${sub}/sha256/${hash}`).uploadData(bytes);
  },
}));

test("a shared link reads the exact bytes from Azure Blob and is refused once it expires", {
  skip,
}, async () => {
  await assertShareExpires(await openStore("share"), 403);
});

test("an erased file is gone by hash, by id and through a link shared before, on Azure Blob", {
  skip,
}, async () => {
  await assertEraseLeavesNothing(await openStore("erase"));
});
