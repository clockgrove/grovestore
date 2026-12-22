import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Storage } from "@google-cloud/storage";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { gsAdapter } from "../src/blob-store-gs.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";

// A live Google Cloud Storage bucket, named by GCS_BUCKET and GCS_SERVICE_ACCOUNT_KEY (the whole
// downloaded JSON key). The release suite sets them; without them every test here skips. Each run
// writes only under its own prefix and removes it.
const VARIABLES = ["GCS_BUCKET", "GCS_SERVICE_ACCOUNT_KEY"];
const missing = VARIABLES.filter((name) => !process.env[name]);
const skip =
  missing.length > 0 ? `needs ${missing.join(", ")} for a live Google Cloud Storage bucket` : false;

const bucketName = process.env.GCS_BUCKET ?? "";
const run = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
  : "local";
const prefix = `grovestore-ci/${run}-${process.platform}-${randomBytes(4).toString("hex")}`;

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const raw = process.env.GCS_SERVICE_ACCOUNT_KEY;
    if (!raw) return undefined;
    const key = JSON.parse(raw);
    return {
      kind: "serviceAccount",
      projectId: key.project_id,
      clientEmail: key.client_email,
      privateKey: key.private_key,
    };
  },
};

const uriFor = (sub: string) => `gs://${bucketName}/${prefix}/${sub}`;

const openStore = (sub: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(gsAdapter)
    .registerCredentialSource(fromEnvironment)
    .open(uriFor(sub));

let bucket: ReturnType<Storage["bucket"]> | undefined;

before(() => {
  if (skip) return;
  const key = JSON.parse(process.env.GCS_SERVICE_ACCOUNT_KEY ?? "{}");
  const storage = new Storage({
    projectId: key.project_id,
    credentials: { client_email: key.client_email, private_key: key.private_key },
  });
  bucket = storage.bucket(bucketName);
});

async function filesUnderPrefix(b: NonNullable<typeof bucket>) {
  const [files] = await b.getFiles({ prefix: `${prefix}/`, autoPaginate: true });
  return files;
}

// Runs after every test, passed or failed: deletes each object under this run's prefix, then fails
// if any is still listed there.
after(async () => {
  const b = bucket;
  if (!b) return;
  for (const file of await filesUnderPrefix(b)) await file.delete();
  const left = (await filesUnderPrefix(b)).map((file) => file.name);
  assert.deepEqual(left, [], `objects left under ${prefix}/ after cleanup`);
});

const put = async (name: string, bytes: Uint8Array) => {
  await (bucket as NonNullable<typeof bucket>).file(name).save(bytes);
};

test("the store suite passes the gs adapter against a live Google Cloud Storage bucket", {
  skip,
}, async (t) => {
  const report = await runStoreSuite({
    adapter: gsAdapter,
    uri: uriFor("suite"),
    credentialSources: [fromEnvironment],
    place: async (hash, bytes) => {
      await put(`${prefix}/suite/sha256/${hash}`, bytes);
    },
  });
  const detail = report.checks
    .map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`)
    .join("\n");
  assert.equal(report.passed, true, detail);
  assert.deepEqual(report.skipped, ["put unsupported"], detail);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
});

test("a shared link reads the exact bytes from Google Cloud Storage and is refused once it expires", {
  skip,
}, async () => {
  const store = await openStore("share");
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

  // Wait past the expiry with a margin for clock skew between this host and Google Cloud Storage.
  const wait = new Date(short.expiresAt).getTime() - Date.now() + 3000;
  await setTimeout(Math.max(wait, 0));
  const expired = await fetch(short.url);
  await expired.body?.cancel();
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 400);
});
