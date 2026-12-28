import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type CredentialSource, StoreError, StoreRegistry } from "../../src/blob-store.ts";
import { runStoreSuite } from "../../src/blob-store-suite.ts";
import { sha256Hex } from "../../src/sha256.ts";
import { cleanup, tempDir } from "./fixture.ts";
import { pausedToken, uploadBytes } from "./store-fixture.ts";
import { after, before, test } from "node:test";
import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { createS3Adapter, s3Adapter } from "../../src/blob-store-s3.ts";
import { assertEraseLeavesNothing, assertShareExpires, s3RemovePrefix } from "./live.ts";
import { MiB, measureRoundTrip } from "./memory.ts";

const MULTIPART_SIZE = 64 * MiB;

export function liveS3Tests(options: {
  provider: string;
  skip: string | false;
  bucket: string;
  prefix: string;
  uriFor: (sub: string) => string;
  config: S3ClientConfig;
  id: string;
  secret: string;
}) {
  const { provider, skip, bucket, prefix, uriFor, config, id, secret } = options;
  const fromEnvironment: CredentialSource = {
    name: "environment",
    resolve: async () => (id && secret ? { kind: "key", id, secret } : undefined),
  };
  const openStore = (sub: string) =>
    new StoreRegistry({ builtIns: false })
      .registerAdapter(s3Adapter)
      .registerCredentialSource(fromEnvironment)
      .open(uriFor(sub));

  let client: S3Client;
  before(() => {
    if (!skip)
      client = new S3Client({
        ...config,
        credentials: { accessKeyId: id, secretAccessKey: secret },
      });
  });
  // Runs after every test, passed or failed: deletes each object and unfinished upload under this
  // run's prefix, then fails if any object is still listed there.
  after(async () => {
    if (client) await s3RemovePrefix(client, bucket, prefix);
  });

  test(`the store suite passes the s3 adapter against a live ${provider} bucket`, {
    skip,
  }, async (t) => {
    const s3 = client;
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

  test(`a multipart-size upload streams back and lands in a file from ${provider}`, {
    skip,
  }, async (t) => {
    const s3 = client;
    const dir = await tempDir("s3-big");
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
      t.diagnostic(
        `${MULTIPART_SIZE / MiB} MiB in ${parts} parts: put ${putMs} ms, get ${getMs} ms`,
      );
    } finally {
      await cleanup(dir);
    }
  });

  test(`a shared link reads the exact bytes from ${provider} and is refused once it expires`, {
    skip,
  }, async () => {
    await assertShareExpires(await openStore("share"), 403);
  });

  test(`an erased file is gone by hash, by id and through a link shared before, on ${provider}`, {
    skip,
  }, async () => {
    await assertEraseLeavesNothing(await openStore("erase"));
  });

  test(`a paused resumable upload continues with only the missing parts, then a changed file is refused and abandoned, on ${provider}`, {
    skip,
  }, async () => {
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
        .registerCredentialSource(fromEnvironment)
        .open(uriFor("resume"));
    const pause = async (path: string) => {
      sent.length = 0;
      pauseAfter = 1;
      controller = new AbortController();
      const token = await pausedToken(await open(), path, 5 * MiB, controller.signal);
      pauseAfter = 0;
      assert.deepEqual(sent, [1]);
      JSON.parse(token);
      assert.ok(!token.includes(secret));
      return token;
    };

    const dir = await tempDir("s3-resume");
    try {
      const path = join(dir, "file.bin");
      const bytes = uploadBytes(11 * MiB, 1);
      await writeFile(path, bytes);
      const hash = sha256Hex(bytes);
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

      const second = uploadBytes(11 * MiB, 2);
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
      assert.equal(await store.has(sha256Hex(second)), false);
      assert.equal(await store.has(sha256Hex(changed)), false);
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

  return { openStore, client: () => client };
}
