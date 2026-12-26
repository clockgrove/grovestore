import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CreateBucketCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { azAdapter } from "../src/blob-store-az.ts";
import { s3Adapter } from "../src/blob-store-s3.ts";
import { type BlobStore, openFiles, StoreRegistry } from "../src/core.ts";
import { startAzurite } from "./helpers/azurite.ts";
import { seaweedfsUnavailable, startSeaweedFs } from "./helpers/seaweedfs.ts";

const names = [
  "my file.txt",
  "my%20file.txt",
  "my%2520file.txt",
  "my+file.txt",
  "a%2Fb.txt",
  "100%.txt",
  "what#1?.txt",
];

async function checkFiles(
  store: BlobStore,
  prefix: string,
  read: (key: string) => Promise<string>,
) {
  const files = openFiles(store);
  const imported = [];
  for await (const finding of files.importOriginals({ prefix: "" })) {
    assert.equal(finding.kind, "imported", finding.key);
    assert.equal(finding.entry.name, finding.key);
    imported.push(finding.key);
  }
  assert.deepEqual(imported.sort(), [...names].sort());

  assert.ok(store.share);
  for (const name of names) {
    const entry = await files.latest(name);
    assert.ok(entry, name);
    assert.equal(entry.name, name);
    assert.equal(await read(`${prefix}/sha256/${entry.hash}`), name);
    const link = await store.share(entry.hash, { expiresInS: 60, fileName: entry.name });
    const response = await fetch(link.url);
    assert.equal(response.status, 200, name);
    assert.equal(await response.text(), name);
    const disposition = response.headers.get("content-disposition");
    assert.equal(
      disposition,
      `attachment; filename="${name.replaceAll("%", "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
  }
}

test("Azure and S3 preserve literal file names through import and download and decode store prefixes once", async (t) => {
  const unavailable = seaweedfsUnavailable();
  if (unavailable) return t.skip(unavailable);

  const azure = await startAzurite();
  t.after(() => azure.stop());
  const az = new StoreRegistry({ builtIns: false })
    .registerAdapter(azAdapter)
    .registerCredentialSource({
      name: "azurite-key",
      resolve: async () => ({ kind: "accountKey", accountKey: azure.accountKey }),
    });
  const server = await startSeaweedFs();
  t.after(() => server.stop());
  const client = new S3Client({
    endpoint: server.endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: server.accessKey, secretAccessKey: server.secretKey },
  });
  t.after(() => client.destroy());
  const s3 = new StoreRegistry({ builtIns: false })
    .registerAdapter(s3Adapter)
    .registerCredentialSource({
      name: "seaweedfs-key",
      resolve: async () => ({ kind: "key", id: server.accessKey, secret: server.secretKey }),
    });

  for (const [bucket, encoded, prefix] of [
    ["percent", "my%2520media", "my%20media"],
    ["space", "my%20media", "my media"],
  ] as const) {
    const container = azure.service.getContainerClient(bucket);
    await container.create();
    for (const name of names) {
      await container.getBlockBlobClient(name).uploadData(Buffer.from(name));
    }
    const azStore = await az.open(
      `az://${azure.account}/${bucket}/${encoded}?endpoint=${encodeURIComponent(azure.endpoint)}`,
    );
    await checkFiles(azStore, prefix, async (key) =>
      (await container.getBlockBlobClient(key).downloadToBuffer()).toString(),
    );

    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    for (const name of names) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: name, Body: name }));
    }
    const s3Store = await s3.open(
      `s3://${bucket}/${encoded}?endpoint=${encodeURIComponent(server.endpoint)}&region=us-east-1&forcePathStyle=true`,
    );
    await checkFiles(s3Store, prefix, async (key) => {
      const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      assert.ok(result.Body);
      return result.Body.transformToString();
    });
  }
});
