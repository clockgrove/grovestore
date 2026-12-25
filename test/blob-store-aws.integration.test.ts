import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { type CredentialSource, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { createS3Adapter, s3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import {
  assertEraseLeavesNothing,
  assertShareExpires,
  livePrefix,
  liveSkip,
  s3RemovePrefix,
} from "./helpers/live.ts";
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

test("an erased file is gone by hash, by id and through a link shared before, on AWS S3", {
  skip,
}, async () => {
  await assertEraseLeavesNothing(await openStore("erase"));
});

function resumeData(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("a paused resumable upload continues with only the missing parts, then a changed file is refused and abandoned, on AWS S3", {
  skip,
}, async () => {
  const transport = (client as S3Client).config.requestHandler;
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
      .registerCredentialSource(fromEnvironment)
      .open(uriFor("resume"));
  const pause = async (path: string) => {
    sent.length = 0;
    pauseAfter = 1;
    controller = new AbortController();
    let token = "";
    await assert.rejects(
      (await open()).putFile(path, {
        partSize: 5 * MiB,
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
    assert.ok(!token.includes(process.env.AWS_S3_SECRET_ACCESS_KEY as string));
    return token;
  };

  const dir = await tempDir("aws-resume");
  try {
    const path = join(dir, "file.bin");
    const bytes = resumeData(11 * MiB, 1);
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

    const second = resumeData(11 * MiB, 2);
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
