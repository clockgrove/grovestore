import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { setFlagsFromString } from "node:v8";
import { after, before, test } from "node:test";
import { HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { s3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { startVersityGateway, type VersityGateway } from "./helpers/versitygw.ts";

// A collection before each sample makes the peak what the transfer holds, not what is yet to be collected.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const MiB = 1024 * 1024;
const OBJECT_SIZE = 768 * MiB;
const CEILING = 256 * MiB;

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

test("the store suite passes the s3 adapter over the wire against versitygw", async () => {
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

function* blocks(): Generator<Uint8Array> {
  for (let counter = 0, filled = 0; filled < OBJECT_SIZE; counter++, filled += MiB) {
    const seed = createHash("sha256").update(`block:${counter}`).digest();
    yield new Uint8Array(Buffer.alloc(MiB, seed));
  }
}

const generated = () => {
  const source = blocks();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = source.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
};

test("an object larger than the memory ceiling moves both ways through s3, multipart", async () => {
  assert.ok(CEILING < OBJECT_SIZE);
  const digest = createHash("sha256");
  for (const block of blocks()) digest.update(block);
  const hash = digest.digest("hex");

  await gateway.bucket("big");
  const store = await openStore(uriFor("big", "big"));
  const dir = await tempDir("versitygw-big");

  const used = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  let peak = 0;
  const sampler = setInterval(() => {
    peak = Math.max(peak, used());
  }, 10);
  try {
    collect();
    await new Promise((resolve) => setTimeout(resolve, 50));
    collect();
    const baseline = used();
    peak = baseline;

    const started = Date.now();
    assert.equal(await store.putStream(hash, generated(), { size: OBJECT_SIZE }), hash);
    const uploaded = Date.now();
    const putPeak = peak;

    const reader = (await store.getStream(hash)).getReader();
    let read = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.length;
    }
    assert.equal(read, OBJECT_SIZE);
    const downloaded = Date.now();

    const path = join(dir, "big.bin");
    await store.getFile(hash, path);
    assert.equal((await stat(path)).size, OBJECT_SIZE);
    clearInterval(sampler);

    const head = await client.send(
      new HeadObjectCommand({ Bucket: "big", Key: `big/sha256/${hash}` }),
    );
    assert.equal(head.ContentLength, OBJECT_SIZE);
    const parts = /-(\d+)"?$/.exec(head.ETag ?? "")?.[1];
    assert.ok(parts && Number(parts) > 1, `expected a multipart ETag, got ${head.ETag}`);

    console.log(
      `peak ${((peak - baseline) / MiB).toFixed(1)} MiB over baseline ${(baseline / MiB).toFixed(1)} MiB ` +
        `(peak ${(peak / MiB).toFixed(1)} MiB, ceiling ${CEILING / MiB} MiB), ${parts} parts, ` +
        `put-phase peak ${((putPeak - baseline) / MiB).toFixed(1)} MiB, put ${uploaded - started} ms, get ${downloaded - uploaded} ms`,
    );
    assert.ok(
      peak < CEILING,
      `memory peaked at ${(peak / MiB).toFixed(1)} MiB, ceiling ${CEILING / MiB} MiB`,
    );
  } finally {
    clearInterval(sampler);
    await cleanup(dir);
  }
});
