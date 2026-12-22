import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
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

// A live Cloudflare R2 bucket, named by the same R2_* variables as the README. The release suite sets
// them; without them every test here skips. Each run writes only under its own prefix and removes it.
const VARIABLES = ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];
const skip = liveSkip(VARIABLES, "a live R2 bucket");

const accountId = process.env.R2_ACCOUNT_ID ?? "";
const bucket = process.env.R2_BUCKET ?? "";
const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
const prefix = livePrefix();
const MULTIPART_SIZE = 64 * MiB;

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const uriFor = (sub: string) =>
  `s3://${bucket}/${prefix}/${sub}?endpoint=${encodeURIComponent(endpoint)}&region=auto`;

const openStore = (sub: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(s3Adapter)
    .registerCredentialSource(fromEnvironment)
    .open(uriFor(sub));

let client: S3Client | undefined;

before(() => {
  if (skip) return;
  client = new S3Client({
    endpoint,
    region: "auto",
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? "",
    },
  });
});

// Runs after every test, passed or failed: deletes each object and unfinished upload under this
// run's prefix, then fails if any object is still listed there.
after(async () => {
  if (client) await s3RemovePrefix(client, bucket, prefix);
});

test("the store suite passes the s3 adapter against a live R2 bucket", { skip }, async (t) => {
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

test("a multipart-size upload streams back and lands in a file from R2", { skip }, async (t) => {
  const s3 = client as S3Client;
  const dir = await tempDir("r2-big");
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

test("a shared link reads the exact bytes from R2 and is refused once it expires", {
  skip,
}, async () => {
  await assertShareExpires(await openStore("share"), 403);
});

test("an erased file is gone by hash, by id and through a link shared before, on R2", {
  skip,
}, async () => {
  await assertEraseLeavesNothing(await openStore("erase"));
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
  const s3 = client as S3Client;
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

function resumeData(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("a paused resumable upload continues with only the missing parts, then a changed file is refused and abandoned, on R2", {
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
    assert.ok(!token.includes(process.env.R2_SECRET_ACCESS_KEY as string));
    return token;
  };

  const dir = await tempDir("r2-resume");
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
