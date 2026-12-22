import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Storage } from "@google-cloud/storage";
import { type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { gsAdapter } from "../src/blob-store-gs.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { assertShareExpires, livePrefix, liveSkip } from "./helpers/live.ts";

// A live Google Cloud Storage bucket, named by GCS_BUCKET and GCS_SERVICE_ACCOUNT_KEY (the whole
// downloaded JSON key). The release suite sets them; without them every test here skips. Each run
// writes only under its own prefix and removes it.
const VARIABLES = ["GCS_BUCKET", "GCS_SERVICE_ACCOUNT_KEY"];
const skip = liveSkip(VARIABLES, "a live Google Cloud Storage bucket");

const bucketName = process.env.GCS_BUCKET ?? "";
const prefix = livePrefix();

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
  await assertShareExpires(await openStore("share"), 400);
});
