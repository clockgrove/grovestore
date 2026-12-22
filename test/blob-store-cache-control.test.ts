import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { after, before, test } from "node:test";
import { BlobServiceClient } from "@azure/storage-blob";
import {
  type BlobStore,
  type CredentialSource,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { azAdapter } from "../src/blob-store-az.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { type Azurite, startAzurite } from "./helpers/azurite.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

const IMMUTABLE = "public, max-age=31536000, immutable";
const KEY_ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/0123456789";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (length: number, seed: number) =>
  Uint8Array.from({ length }, (_, i) => (i * 31 + seed) % 251);

const keySource: CredentialSource = {
  name: "keys",
  resolve: async () => ({ kind: "key", id: KEY_ID, secret: SECRET }),
};

async function invalidInput(run: Promise<unknown>) {
  await assert.rejects(
    run,
    (error) => error instanceof StoreError && error.kind === "invalid_input",
  );
}

async function openS3(query: string) {
  const stub = createS3Stub("aws", { keys: { [KEY_ID]: SECRET } });
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource(keySource)
    .open(`s3://bucket/pre${query}`);
  return { stub, store };
}

const writes = (stub: ReturnType<typeof createS3Stub>) =>
  stub.requests.filter(
    (r) => r.operation === "PutObject" || r.operation === "CreateMultipartUpload",
  );

test("s3 sends the immutable Cache-Control on a small put and on a multipart put", async () => {
  const { stub, store } = await openS3("?cacheControl=immutable");
  await store.put(bytesOf(100, 1));
  await store.put(bytesOf(5 * 1024 * 1024 + 1, 2));
  assert.deepEqual(
    writes(stub).map((r) => [r.operation, r.headers["cache-control"]]),
    [
      ["PutObject", IMMUTABLE],
      ["CreateMultipartUpload", IMMUTABLE],
    ],
  );
});

test("s3 sends no Cache-Control without the option", async () => {
  const { stub, store } = await openS3("");
  await store.put(bytesOf(100, 1));
  await store.put(bytesOf(5 * 1024 * 1024 + 1, 2));
  assert.equal(writes(stub).length, 2);
  assert.deepEqual(
    writes(stub).filter((r) => "cache-control" in r.headers),
    [],
  );
});

test("an s3 upload link carries Cache-Control only with the option, and the link accepts those headers", async () => {
  const bytes = bytesOf(200, 3);
  const hash = sha(bytes);
  const checksum = Buffer.from(hash, "hex").toString("base64");
  const plain = await openS3("");
  assert.deepEqual((await plain.store.uploadLink?.(hash, { size: 200, expiresInS: 60 }))?.headers, {
    "if-none-match": "*",
    "x-amz-checksum-sha256": checksum,
  });

  const { stub, store } = await openS3("?cacheControl=immutable");
  assert.ok(store.uploadLink);
  const link = await store.uploadLink(hash, { size: 200, expiresInS: 60 });
  assert.deepEqual(link.headers, {
    "if-none-match": "*",
    "x-amz-checksum-sha256": checksum,
    "cache-control": IMMUTABLE,
  });
  const sent = await stub.fetch(link.url, { method: "PUT", headers: link.headers, body: bytes });
  assert.equal(sent.ok, true, await sent.text());
  assert.deepEqual(new Uint8Array(await store.get(hash)), bytes);
});

test("an s3 store refuses a cacheControl value other than immutable", async () => {
  await invalidInput(openS3("?cacheControl=forever"));
});

test("gs records the immutable Cache-Control on a put only with the option", async (t) => {
  const { adapter, metadataOf } = await gsStub(t);
  const credentialSources: CredentialSource[] = [
    {
      name: "gs",
      resolve: async () => ({
        kind: "serviceAccount",
        projectId: "p",
        clientEmail: "a@b.invalid",
        privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ format: "pem", type: "pkcs8" })
          .toString(),
      }),
    },
  ];
  const registry = new StoreRegistry({ builtIns: false });
  registry.registerAdapter(adapter);
  for (const source of credentialSources) registry.registerCredentialSource(source);
  const put = async (uri: string, seed: number) => {
    const bytes = bytesOf(50, seed);
    await (await registry.open(uri)).put(bytes);
    return metadataOf(sha(bytes))?.cacheControl;
  };
  assert.equal(await put("gs://my-bucket/pre?cacheControl=immutable", 4), IMMUTABLE);
  assert.equal(await put("gs://my-bucket/pre", 5), undefined);
  await invalidInput(registry.open("gs://my-bucket/pre?cacheControl=forever"));
  await invalidInput(registry.open("gs://my-bucket/pre?cacheControl=immutable&other=1"));
});

test("az refuses a cacheControl value other than immutable", async () => {
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter(azAdapter);
  await invalidInput(registry.open("az://acct/container/pre?cacheControl=forever"));
});

let azurite: Azurite;
before(
  async () => {
    azurite = await startAzurite();
  },
  { timeout: 90_000 },
);
after(() => azurite?.stop());

test("az stores the immutable Cache-Control on a blob only with the option", async () => {
  const { account, accountKey, endpoint, service } = azurite;
  await service.getContainerClient("cache").create();
  const key: CredentialSource = {
    name: "azurite-key",
    resolve: async () => ({ kind: "accountKey", accountKey }),
  };
  const registry = new StoreRegistry({ builtIns: false })
    .registerAdapter(azAdapter)
    .registerCredentialSource(key);
  const put = async (prefix: string, option: string, seed: number) => {
    const bytes = bytesOf(70, seed);
    const store: BlobStore = await registry.open(
      `az://${account}/cache/${prefix}?endpoint=${encodeURIComponent(endpoint)}${option}`,
    );
    await store.put(bytes);
    const blob = (service as BlobServiceClient)
      .getContainerClient("cache")
      .getBlobClient(`${prefix}/sha256/${sha(bytes)}`);
    return (await blob.getProperties()).cacheControl;
  };
  assert.equal(await put("with", "&cacheControl=immutable", 6), IMMUTABLE);
  assert.equal(await put("without", "", 7), undefined);
});
