import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { s3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { assertShareExpires, livePrefix, liveSkip, s3RemovePrefix } from "./helpers/live.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { MiB, measureRoundTrip } from "./helpers/memory.ts";

// A live AWS S3 bucket, named by the AWS_S3_* variables. The release suite sets them; without them
// every test here skips. Each run writes only under its own prefix and removes it.
const VARIABLES = [
  "AWS_S3_BUCKET",
  "AWS_S3_REGION",
  "AWS_S3_ACCESS_KEY_ID",
  "AWS_S3_SECRET_ACCESS_KEY",
];
const skip = liveSkip(VARIABLES, "a live AWS S3 bucket");

const bucket = process.env.AWS_S3_BUCKET ?? "";
const region = process.env.AWS_S3_REGION ?? "";
const prefix = livePrefix();
const MULTIPART_SIZE = 64 * MiB;

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.AWS_S3_ACCESS_KEY_ID;
    const secret = process.env.AWS_S3_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const uriFor = (sub: string) =>
  `s3://${bucket}/${prefix}/${sub}?region=${encodeURIComponent(region)}`;

const openStore = (sub: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(s3Adapter)
    .registerCredentialSource(fromEnvironment)
    .open(uriFor(sub));

let client: S3Client | undefined;

before(() => {
  if (skip) return;
  client = new S3Client({
    region,
    credentials: {
      accessKeyId: process.env.AWS_S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.AWS_S3_SECRET_ACCESS_KEY ?? "",
    },
  });
});

// Runs after every test, passed or failed: deletes each object and unfinished upload under this
// run's prefix, then fails if any object is still listed there.
after(async () => {
  if (client) await s3RemovePrefix(client, bucket, prefix);
});

test("the store suite passes the s3 adapter against a live AWS S3 bucket", { skip }, async (t) => {
  const s3 = client as S3Client;
  const report = await runStoreSuite({
    adapter: s3Adapter,
    uri: uriFor("suite"),
    credentialSources: [fromEnvironment],
    place: async (hash, bytes) => {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${prefix}/suite/sha256/${hash}`,
          Body: bytes,
        }),
      );
    },
  });
  const detail = report.checks
    .map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`)
    .join("\n");
  assert.equal(report.passed, true, detail);
  assert.deepEqual(report.skipped, ["put unsupported"], detail);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
});

test("a multipart-size upload streams back and lands in a file from AWS S3", {
  skip,
}, async (t) => {
  const s3 = client as S3Client;
  const dir = await tempDir("aws-big");
  try {
    const store = await openStore("big");
    const { hash, putMs, getMs } = await measureRoundTrip(store, MULTIPART_SIZE, dir);
    const head = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: `${prefix}/big/sha256/${hash}` }),
    );
    assert.equal(head.ContentLength, MULTIPART_SIZE);
    const parts = /-(\d+)"?$/.exec(head.ETag ?? "")?.[1];
    assert.ok(parts && Number(parts) > 1, `expected a multipart ETag, got ${head.ETag}`);
    assert.equal(await store.has(hash), true);
    t.diagnostic(`${MULTIPART_SIZE / MiB} MiB in ${parts} parts: put ${putMs} ms, get ${getMs} ms`);
  } finally {
    await cleanup(dir);
  }
});

test("a shared link reads the exact bytes from AWS S3 and is refused once it expires", {
  skip,
}, async () => {
  await assertShareExpires(await openStore("share"), 403);
});
