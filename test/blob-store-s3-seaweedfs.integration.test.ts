import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  CreateBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { s3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { type SeaweedFs, seaweedfsUnavailable, startSeaweedFs } from "./helpers/seaweedfs.ts";

const skip = seaweedfsUnavailable() ?? false;
let server: SeaweedFs;
let client: S3Client;

before(
  async () => {
    if (skip) return;
    server = await startSeaweedFs();
    client = new S3Client({
      endpoint: server.endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: server.accessKey, secretAccessKey: server.secretKey },
    });
  },
  { timeout: 180000 },
);

after(async () => {
  client?.destroy();
  await server?.stop();
});

const keySource = (): CredentialSource => ({
  name: "seaweedfs-key",
  resolve: async () => ({ kind: "key", id: server.accessKey, secret: server.secretKey }),
});

const uriFor = (bucket: string, prefix: string, options = "") =>
  `s3://${bucket}/${prefix}?endpoint=${encodeURIComponent(server.endpoint)}&region=us-east-1&forcePathStyle=true${options}`;

const openStore = (uri: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(s3Adapter)
    .registerCredentialSource(keySource())
    .open(uri);

const modes = [
  { label: "", options: "" },
  { label: " with conditional writes off", options: "&conditionalWrites=false" },
];

for (const [i, { label, options }] of modes.entries()) {
  const bucket = `suite${i}`;

  test(`the store suite passes the s3 adapter over the wire against SeaweedFS${label}`, {
    skip,
  }, async (t) => {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    const report = await runStoreSuite({
      adapter: s3Adapter,
      uri: uriFor(bucket, "suite", options),
      credentialSources: [keySource()],
      place: async (hash, bytes) => {
        await client.send(
          new PutObjectCommand({ Bucket: bucket, Key: `suite/sha256/${hash}`, Body: bytes }),
        );
      },
    });
    const detail = report.checks
      .map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`)
      .join("\n");
    assert.equal(report.passed, true, detail);
    assert.deepEqual(
      report.skipped,
      options === "" ? ["put unsupported"] : ["put unsupported", "upload link"],
    );
    t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
  });

  test(`a second write of the same blob leaves the stored object untouched${label}`, {
    skip,
  }, async () => {
    const Bucket = `twice${i}`;
    await client.send(new CreateBucketCommand({ Bucket }));
    const store = await openStore(uriFor(Bucket, "p", options));
    const bytes = new TextEncoder().encode("the same bytes, twice");
    const hash = await store.put(bytes);
    const head = () => client.send(new HeadObjectCommand({ Bucket, Key: `p/sha256/${hash}` }));
    const first = await head();
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(await store.put(bytes), hash);
    const second = await head();
    assert.equal(second.ETag, first.ETag);
    assert.equal(second.LastModified?.getTime(), first.LastModified?.getTime());
  });
}
