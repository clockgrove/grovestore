import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  type S3Client,
} from "@aws-sdk/client-s3";
import { type BlobStore, StoreError } from "../../src/blob-store.ts";
import { openFiles } from "../../src/blob-store-files.ts";

// What the live tests (test/blob-store-{r2,aws,azure,gcs}.integration.test.ts) share: the skip reason, the
// run's own prefix, the shared-link flows and the S3 cleanup under that prefix.

/** The skip reason naming each absent variable, or false when all are set. */
export function liveSkip(variables: string[], what: string): string | false {
  const missing = variables.filter((name) => !process.env[name]);
  return missing.length > 0 ? `needs ${missing.join(", ")} for ${what}` : false;
}

/** A prefix unique to this run, platform and process, under which one live test file writes. */
export function livePrefix(): string {
  const run = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
    : "local";
  return `grovestore-ci/${run}-${process.platform}-${randomBytes(4).toString("hex")}`;
}

/**
 * Puts 4 KiB, shares it for 300 s and for 2 s, reads the exact bytes through both links, waits past
 * the short link's expiry with a margin for clock skew between this host and the service, and
 * asserts the service then refuses it with `refusedStatus`.
 */
export async function assertShareExpires(store: BlobStore, refusedStatus: number): Promise<void> {
  const bytes = randomBytes(4096);
  const hash = await store.put(bytes);
  assert.ok(store.share);

  const long = await store.share(hash, { expiresInS: 300 });
  assert.equal(long.expiresInS, 300);
  assert.equal(long.limitedBy, undefined);
  const read = await fetch(long.url);
  assert.equal(read.status, 200);
  assert.deepEqual(new Uint8Array(await read.arrayBuffer()), new Uint8Array(bytes));

  const short = await store.share(hash, { expiresInS: 2 });
  const early = await fetch(short.url);
  assert.equal(early.status, 200);
  assert.deepEqual(new Uint8Array(await early.arrayBuffer()), new Uint8Array(bytes));

  const wait = new Date(short.expiresAt).getTime() - Date.now() + 3000;
  await setTimeout(Math.max(wait, 0));
  const expired = await fetch(short.url);
  await expired.body?.cancel();
  assert.equal(expired.ok, false);
  assert.equal(expired.status, refusedStatus);
}

/**
 * Stores 4 KiB as a named file, reads the exact bytes through a link shared for 300 s, erases the
 * file at once, and asserts the blob is gone by hash and by id and the link made before is refused:
 * 404, or 403 where the service hides a missing key from a signer without list permission (AWS S3).
 */
export async function assertEraseLeavesNothing(store: BlobStore): Promise<void> {
  const files = openFiles(store);
  const bytes = randomBytes(4096);
  const entry = await files.put(bytes, { name: "erase/a.bin" });
  assert.ok(store.share);
  const link = await store.share(entry.hash, { expiresInS: 300 });
  const before = await fetch(link.url);
  assert.equal(before.status, 200);
  assert.deepEqual(new Uint8Array(await before.arrayBuffer()), new Uint8Array(bytes));

  assert.deepEqual(await files.erase(entry.id, { keepWrittenWithinMs: 0 }), {
    removed: true,
    fileDeleted: true,
  });

  assert.equal(await store.has(entry.hash), false);
  const isNotFound = (error: unknown) => error instanceof StoreError && error.kind === "not_found";
  await assert.rejects(store.get(entry.hash), isNotFound);
  await assert.rejects(files.get(entry.id), isNotFound);
  const after = await fetch(link.url);
  await after.body?.cancel();
  assert.ok([403, 404].includes(after.status), `the link answered ${after.status}`);
}

/** Every key under `${prefix}/` in an S3 bucket, across pages. */
export async function s3KeysUnderPrefix(
  s3: S3Client,
  bucket: string,
  prefix: string,
): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: `${prefix}/`,
        ...(token ? { ContinuationToken: token } : {}),
      }),
    );
    for (const object of page.Contents ?? []) if (object.Key) keys.push(object.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

/**
 * Aborts each unfinished upload and deletes each object under `${prefix}/`, then fails if any object
 * is still listed there. Destroys the client either way.
 */
export async function s3RemovePrefix(s3: S3Client, bucket: string, prefix: string): Promise<void> {
  try {
    const uploads = await s3.send(
      new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: `${prefix}/` }),
    );
    for (const upload of uploads.Uploads ?? []) {
      if (!upload.Key || !upload.UploadId) continue;
      await s3.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: upload.Key,
          UploadId: upload.UploadId,
        }),
      );
    }
    for (const key of await s3KeysUnderPrefix(s3, bucket, prefix)) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
    const left = await s3KeysUnderPrefix(s3, bucket, prefix);
    assert.deepEqual(left, [], `objects left under ${prefix}/ after cleanup`);
  } finally {
    s3.destroy();
  }
}
