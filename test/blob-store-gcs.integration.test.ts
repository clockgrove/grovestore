import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Storage } from "@google-cloud/storage";
import { JWT } from "google-auth-library";
import { type CredentialSource, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { gsAdapter } from "../src/blob-store-gs.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import {
  assertEraseLeavesNothing,
  assertShareExpires,
  livePrefix,
  liveSkip,
} from "./helpers/live.ts";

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

const openStore = (sub: string, send?: typeof fetch) =>
  new StoreRegistry({ builtIns: false, ...(send ? { fetch: send } : {}) })
    .registerAdapter(gsAdapter)
    .registerCredentialSource(fromEnvironment)
    .open(uriFor(sub));

let bucket: ReturnType<Storage["bucket"]> | undefined;

before(() => {
  if (skip) return;
  const key = JSON.parse(process.env.GCS_SERVICE_ACCOUNT_KEY ?? "{}");
  const storage = new Storage({
    projectId: key.project_id,
    authClient: new JWT({
      email: key.client_email,
      key: key.private_key,
      scopes: ["https://www.googleapis.com/auth/devstorage.read_write"],
    }),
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
  assert.deepEqual(report.skipped, ["put unsupported", "upload link"], detail);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
});

test("a shared link reads the exact bytes from Google Cloud Storage and is refused once it expires", {
  skip,
}, async () => {
  await assertShareExpires(await openStore("share"), 400);
});

test("an erased file is gone by hash, by id and through a link shared before, on Google Cloud Storage", {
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

test("a paused resumable upload continues from its stored parts, then a changed file is refused and abandoned, on Google Cloud Storage", {
  skip,
}, async () => {
  const PART = 64 * 1024;
  const b = bucket as NonNullable<typeof bucket>;
  const storedParts = async () =>
    (await filesUnderPrefix(b)).map((file) => file.name).filter((name) => name.includes(".parts/"));
  const pause = async (path: string) => {
    const controller = new AbortController();
    // Aborts on the first stored part's answer, which putFile still waits for.
    const send: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (response.ok && String(input).includes("/upload/")) controller.abort(new Error("paused"));
      return response;
    };
    let token = "";
    await assert.rejects(
      (await openStore("resume", send)).putFile(path, {
        partSize: PART,
        signal: controller.signal,
        onResumeToken: (value) => {
          token = value;
        },
      }),
      /paused/,
    );
    assert.ok((await storedParts()).length >= 1);
    JSON.parse(token);
    assert.doesNotMatch(token, /PRIVATE KEY|Bearer|access_token/i);
    return token;
  };

  const dir = await tempDir("gcs-resume");
  try {
    const path = join(dir, "file.bin");
    const bytes = resumeData(PART * 2 + 1000, 1);
    await writeFile(path, bytes);
    const hash = sha256Of(bytes);
    const operations = (await (await openStore("resume")).describe()).operations.put;
    assert.equal(operations.resumes, true);
    assert.equal(operations.removesParts, true);
    const token = await pause(path);
    assert.equal(await (await openStore("resume")).has(hash), false);

    const store = await openStore("resume");
    assert.equal(await store.putFile(path, { resume: token }), hash);
    assert.deepEqual(await store.get(hash), bytes);
    assert.deepEqual(await storedParts(), []);

    const second = resumeData(PART * 2 + 1000, 2);
    await writeFile(path, second);
    const secondToken = await pause(path);
    const changed = Uint8Array.from(second);
    changed[7] = (changed[7] ?? 0) ^ 0xff;
    await writeFile(path, changed);
    await assert.rejects(
      (await openStore("resume")).putFile(path, { resume: secondToken }),
      (error) =>
        error instanceof StoreError &&
        error.kind === "hash_mismatch" &&
        error.details.reason === "changed",
    );
    assert.equal(await store.has(sha256Of(second)), false);
    assert.equal(await store.has(sha256Of(changed)), false);
    await writeFile(path, second);
    const last = await openStore("resume");
    assert.equal(await last.abandonUpload?.(secondToken), true);
    assert.deepEqual(await storedParts(), []);
    // gs cannot tell an abandoned upload from one with no part sent yet: the resume sends every part again.
    assert.equal(await last.putFile(path, { resume: secondToken }), sha256Of(second));
    assert.deepEqual(await last.get(sha256Of(second)), second);
    assert.deepEqual(await storedParts(), []);
  } finally {
    await cleanup(dir);
  }
});
