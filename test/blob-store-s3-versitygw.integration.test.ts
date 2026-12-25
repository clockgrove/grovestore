import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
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
import { type CredentialSource, StoreError, StoreRegistry } from "../src/blob-store.ts";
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

function resumeData(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("a paused resumable upload continues in a new store with only the missing parts, over the wire", async () => {
  const MIB = 1024 * 1024;
  const Bucket = "resume";
  await gateway.bucket(Bucket);
  const dir = await tempDir("versitygw-resume");
  try {
    const transport = client.config.requestHandler;
    const sent: number[] = [];
    let pauseAfter = 0;
    let controller = new AbortController();
    const open = () =>
      new StoreRegistry({ builtIns: false })
        .registerAdapter(
          createS3Adapter({
            requestHandler: {
              async handle(...args: Parameters<typeof transport.handle>) {
                const answer = await transport.handle(...args);
                const number = args[0].query?.partNumber;
                if (args[0].method === "PUT" && number !== undefined) {
                  sent.push(Number(number));
                  if (sent.length === pauseAfter) controller.abort(new Error("paused"));
                }
                return answer;
              },
            },
          }),
        )
        .registerCredentialSource(keySource())
        .open(uriFor(Bucket, "resume"));
    const pause = async (path: string) => {
      sent.length = 0;
      pauseAfter = 1;
      controller = new AbortController();
      let token = "";
      await assert.rejects(
        (await open()).putFile(path, {
          partSize: 5 * MIB,
          signal: controller.signal,
          onResumeToken: (value) => {
            token = value;
          },
        }),
        /paused/,
      );
      pauseAfter = 0;
      assert.deepEqual(sent, [1]);
      JSON.parse(token);
      assert.ok(!token.includes(gateway.secretKey));
      assert.ok(!token.includes(gateway.accessKey));
      return token;
    };

    const path = join(dir, "file.bin");
    const bytes = resumeData(11 * MIB, 1);
    await writeFile(path, bytes);
    const hash = sha256Of(bytes);
    const operations = (await (await open()).describe()).operations.put;
    assert.equal(operations.resumes, true);
    assert.equal(operations.removesParts, true);
    const token = await pause(path);
    assert.equal(await (await open()).has(hash), false);

    sent.length = 0;
    const store = await open();
    assert.equal(await store.putFile(path, { resume: token }), hash);
    assert.deepEqual(sent, [2, 3]);
    assert.deepEqual(await store.get(hash), bytes);

    const second = resumeData(11 * MIB, 2);
    await writeFile(path, second);
    const secondToken = await pause(path);
    const changed = Uint8Array.from(second);
    changed[7] = (changed[7] ?? 0) ^ 0xff;
    await writeFile(path, changed);
    await assert.rejects(
      (await open()).putFile(path, { resume: secondToken }),
      (error) =>
        error instanceof StoreError &&
        error.kind === "hash_mismatch" &&
        error.details.reason === "changed",
    );
    assert.equal(await store.has(sha256Of(second)), false);
    assert.equal(await store.has(sha256Of(changed)), false);
    await writeFile(path, second);
    const last = await open();
    assert.equal(await last.abandonUpload?.(secondToken), true);
    await assert.rejects(
      last.putFile(path, { resume: secondToken }),
      (error) => error instanceof StoreError && error.kind === "not_found",
    );
  } finally {
    await cleanup(dir);
  }
});
