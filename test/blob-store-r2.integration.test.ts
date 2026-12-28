import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { MiB } from "./helpers/memory.ts";
import { livePrefix, liveSkip } from "./helpers/live.ts";
import { liveS3Tests } from "./helpers/live-s3.ts";

// A live Cloudflare R2 bucket, named by the same R2_* variables as the README. The release suite sets
// them; without them every test here skips. Each run writes only under its own prefix and removes it.
const VARIABLES = ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const skip = liveSkip(VARIABLES, "a live R2 bucket");

const accountId = process.env.R2_ACCOUNT_ID ?? "";
const bucket = process.env.R2_BUCKET ?? "";
const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
const prefix = livePrefix();
const uriFor = (sub: string) =>
  `s3://${bucket}/${prefix}/${sub}?endpoint=${encodeURIComponent(endpoint)}&region=auto`;

const { openStore, client } = liveS3Tests({
  provider: "R2",
  skip,
  bucket,
  prefix,
  uriFor,
  config: {
    endpoint,
    region: "auto",
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  },
  id: process.env.R2_ACCESS_KEY_ID ?? "",
  secret: process.env.R2_SECRET_ACCESS_KEY ?? "",
});

test("Git LFS media pushed from one clone arrives in another through R2", { skip }, async () => {
  const dir = await tempDir("r2-lfs");
  try {
    const cli = resolve(import.meta.dirname, "../src/cli.ts");
    const uri = uriFor("lfs");
    const env = {
      ...process.env,
      AWS_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
    };
    await writeFile(
      join(dir, "gitconfig"),
      "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n",
    );
    const exec = (cwd: string, cmd: string, ...args: string[]) =>
      promisify(execFile)(cmd, args, { cwd, env, timeout: 120_000 });
    const [remote, first, second] = ["remote.git", "first", "second"].map((n) => join(dir, n)) as [
      string,
      string,
      string,
    ];
    await exec(dir, "git", "lfs", "install", "--skip-repo");
    await exec(dir, "git", "init", "--bare", remote);
    await mkdir(first);
    await exec(first, "git", "init");
    await exec(first, "git", "remote", "add", "origin", remote);
    await exec(first, "git", "lfs", "track", "*.bin");
    const { stdout } = await exec(first, process.execPath, cli, "lfs", "setup", uri);
    assert.ok(!stdout.includes(process.env.R2_SECRET_ACCESS_KEY ?? ""));
    const media = [randomBytes(1000), randomBytes(12 * MiB)]; // the second is a multipart upload
    for (const [i, bytes] of media.entries()) await writeFile(join(first, `${i}.bin`), bytes);
    await exec(first, "git", "add", ".");
    await exec(first, "git", "commit", "-m", "media");
    await exec(first, "git", "push", "origin", "main");

    await exec(dir, "git", "clone", "--no-checkout", remote, second);
    await exec(second, process.execPath, cli, "lfs", "setup", uri);
    await exec(second, "git", "checkout", "main");
    await exec(second, "git", "lfs", "fsck");
    for (const [i, bytes] of media.entries()) {
      assert.ok(bytes.equals(await readFile(join(second, `${i}.bin`))), `${i}.bin differs`);
    }
  } finally {
    await cleanup(dir);
  }
});

test("put with refresh makes a held blob newer than a sweep cutoff and keeps its content type", {
  skip,
}, async () => {
  const s3 = client();
  const store = await openStore("refresh");
  assert.ok(store.listEntries && store.removeIf);
  const bytes = randomBytes(256);
  const hash = await store.put(bytes);
  const key = `${prefix}/refresh/sha256/${hash}`;
  const before = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  let written: number | undefined;
  for await (const entry of store.listEntries())
    if (entry.hash === hash) written = entry.identity.modifiedAt;
  assert.ok(written !== undefined);
  await setTimeout(1100);
  const cutoff = Date.now();
  await setTimeout(1000);
  assert.equal(await store.put(bytes, { refresh: true }), hash);
  assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: cutoff }), {
    status: "kept",
    reason: "newer",
  });
  assert.equal(await store.has(hash), true);
  const after = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  assert.equal(after.ContentType, before.ContentType);
  assert.ok((after.LastModified?.getTime() ?? 0) > written);
});
