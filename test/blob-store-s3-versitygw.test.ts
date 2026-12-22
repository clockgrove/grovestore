import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  DeleteObjectCommand,
  ListObjectVersionsCommand,
  PutBucketVersioningCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { createS3Adapter, s3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { assertFlatMemory, measureRoundTrip, SIZES } from "./helpers/memory.ts";
import { startVersityGateway, type VersityGateway } from "./helpers/versitygw.ts";

let gateway: VersityGateway;
let client: S3Client;

before(
  async () => {
    gateway = await startVersityGateway();
    client = new S3Client({
      endpoint: gateway.endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: gateway.accessKey, secretAccessKey: gateway.secretKey },
    });
  },
  { timeout: 120000 },
);

after(async () => {
  client?.destroy();
  await gateway?.stop();
});

const keySource = (): CredentialSource => ({
  name: "versitygw-key",
  resolve: async () => ({ kind: "key", id: gateway.accessKey, secret: gateway.secretKey }),
});

const uriFor = (bucket: string, prefix: string) =>
  `s3://${bucket}/${prefix}?endpoint=${encodeURIComponent(gateway.endpoint)}&region=us-east-1&forcePathStyle=true`;

const openStore = (uri: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(s3Adapter)
    .registerCredentialSource(keySource())
    .open(uri);

test("the store suite passes the s3 adapter over the wire against versitygw", async (t) => {
  await gateway.bucket("suite");
  const report = await runStoreSuite({
    adapter: s3Adapter,
    uri: uriFor("suite", "suite"),
    credentialSources: [keySource()],
    place: async (hash, bytes) => {
      await client.send(
        new PutObjectCommand({ Bucket: "suite", Key: `suite/sha256/${hash}`, Body: bytes }),
      );
    },
  });
  const detail = report.checks
    .map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`)
    .join("\n");
  assert.equal(report.passed, true, detail);
  assert.deepEqual(report.skipped, ["put unsupported"]);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
  assert.equal(
    report.checks.some((c) => c.status === "failed"),
    false,
    detail,
  );
});

test("a second write of the same blob leaves the stored object untouched", async () => {
  await gateway.bucket("twice");
  const store = await openStore(uriFor("twice", "p"));
  const bytes = new TextEncoder().encode("the same bytes, twice");
  const hash = await store.put(bytes);
  const head = () =>
    client.send(new HeadObjectCommand({ Bucket: "twice", Key: `p/sha256/${hash}` }));
  const first = await head();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(await store.put(bytes), hash);
  const second = await head();
  assert.equal(second.ETag, first.ETag);
  assert.equal(second.LastModified?.getTime(), first.LastModified?.getTime());
});

test("memory stays flat as the object doubles, multipart through s3", async () => {
  const dir = await tempDir("versitygw-big");
  const peaks: number[] = [];
  try {
    for (const [i, size] of SIZES.entries()) {
      const bucket = `big${i}`;
      await gateway.bucket(bucket);
      const store = await openStore(uriFor(bucket, "big"));
      const { hash, peak } = await measureRoundTrip(store, size, dir);
      peaks.push(peak);
      const head = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: `big/sha256/${hash}` }),
      );
      assert.equal(head.ContentLength, size);
      const parts = /-(\d+)"?$/.exec(head.ETag ?? "")?.[1];
      assert.ok(parts && Number(parts) > 1, `expected a multipart ETag, got ${head.ETag}`);
    }
    assertFlatMemory(SIZES, peaks);
  } finally {
    await cleanup(dir);
  }
});

test("guarded removal creates a delete marker and the earlier version can be restored", async () => {
  const Bucket = "versioned";
  await gateway.bucket(Bucket);
  await client.send(
    new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: "Enabled" } }),
  );
  const store = await openStore(uriFor(Bucket, "p"));
  assert.ok(store.listEntries && store.removeIf);
  const bytes = new TextEncoder().encode("restore me");
  const hash = await store.put(bytes);
  const Key = `p/sha256/${hash}`;
  const head = await client.send(new HeadObjectCommand({ Bucket, Key }));
  assert.ok(head.VersionId && head.ETag && head.LastModified);
  const identity = { modifiedAt: head.LastModified.getTime(), etag: head.ETag };
  const entries = [];
  for await (const entry of store.listEntries()) entries.push(entry);
  assert.deepEqual(entries, [{ hash, identity, size: bytes.length }]);
  assert.deepEqual(await store.removeIf(hash, { unchangedSince: identity }), { status: "removed" });
  assert.equal(await store.has(hash), false);
  const history = await client.send(new ListObjectVersionsCommand({ Bucket, Prefix: Key }));
  assert.equal(history.Versions?.[0]?.VersionId, head.VersionId);
  const marker = history.DeleteMarkers?.[0];
  assert.ok(marker?.IsLatest && marker.VersionId);
  await client.send(new DeleteObjectCommand({ Bucket, Key, VersionId: marker.VersionId }));
  assert.deepEqual(await store.get(hash), bytes);
});

test("versitygw enforces the ETag when a write lands between LIST and DELETE", async () => {
  const Bucket = "concurrent";
  await gateway.bucket(Bucket);
  const bytes = new TextEncoder().encode("new bytes");
  const uri = uriFor(Bucket, "p");
  const hash = await (await openStore(uri)).put(bytes);
  const Key = `p/sha256/${hash}`;
  const replace = (Body: Uint8Array) => client.send(new PutObjectCommand({ Bucket, Key, Body }));
  await replace(new TextEncoder().encode("old bytes"));
  const transport = client.config.requestHandler;
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(
      createS3Adapter({
        requestHandler: {
          async handle(...args: Parameters<typeof transport.handle>) {
            if (args[0].method === "DELETE") await replace(bytes);
            return transport.handle(...args);
          },
        },
      }),
    )
    .registerCredentialSource(keySource())
    .open(uri);
  assert.ok(store.listEntries && store.removeIf);
  const entries = [];
  for await (const entry of store.listEntries()) entries.push(entry);
  const [entry] = entries;
  assert.ok(entry);
  assert.deepEqual(await store.removeIf(hash, { unchangedSince: entry.identity }), {
    status: "kept",
    reason: "changed",
  });
  assert.deepEqual(await store.get(hash), bytes);
});
