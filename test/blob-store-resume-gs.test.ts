import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";

const uri = "gs://my-bucket/pre";
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
const credentialSources = [
  {
    name: "gs",
    async resolve() {
      return {
        kind: "serviceAccount" as const,
        projectId: "gs-tests",
        clientEmail: "test@example.invalid",
        privateKey,
      };
    },
  },
];
const PART = 64 * 1024;

function data(length: number, seed: number) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

async function setup(t: TestContext, bytes: Uint8Array) {
  const stub = await gsStub(t);
  const dir = await tempDir("resume-gs");
  t.after(() => cleanup(dir));
  const path = join(dir, "file.bin");
  await writeFile(path, bytes);
  const open = () => openBlobStore(uri, { adapters: [stub.adapter], credentialSources });
  return { stub, path, open };
}

async function pause(
  store: Awaited<ReturnType<typeof openBlobStore>>,
  path: string,
  stub: Awaited<ReturnType<typeof gsStub>>,
) {
  let token = "";
  const controller = new AbortController();
  const before = stub.knobs.partUploads.length;
  const timer = setInterval(() => {
    if (stub.knobs.partUploads.length > before) controller.abort(new Error("paused"));
  }, 1);
  try {
    await assert.rejects(
      store.putFile(path, {
        partSize: PART,
        signal: controller.signal,
        onResumeToken: (value) => {
          token = value;
        },
      }),
      /paused/,
    );
  } finally {
    clearInterval(timer);
  }
  return token;
}

test("gs resumes an upload from a token in a new store", async (t) => {
  const bytes = data(PART * 2 + 1000, 1);
  const { stub, path, open } = await setup(t, bytes);
  const first = await open();
  const operations = (await first.describe()).operations.put;
  assert.equal(operations.resumes, true);
  assert.equal(operations.removesParts, true);
  const token = await pause(first, path, stub);
  const hash = sha256Hex(bytes);
  const parsed = JSON.parse(token);
  assert.equal(parsed.hash, hash);
  assert.doesNotMatch(token, /PRIVATE KEY|Bearer|fixture-|session|access_token/i);
  assert.ok(token.length < 300);
  assert.equal(stub.metadataOf(hash), undefined);

  const uploaded = stub.knobs.partUploads.length;
  assert.ok(uploaded >= 1 && uploaded < 3);
  const second = await open();
  assert.equal(await second.putFile(path, { partSize: PART, resume: token }), hash);
  assert.equal(stub.knobs.partUploads.length, 3);
  assert.equal(new Set(stub.knobs.partUploads).size, 3);
  assert.deepEqual(Buffer.from(await second.get(hash)), Buffer.from(bytes));
  const listed: string[] = [];
  for await (const item of second.list!()) listed.push(item);
  assert.deepEqual(listed, [hash]);
  assert.deepEqual(stub.partNames(), []);
});

test("gs refuses a changed file and stores nothing under the hash", async (t) => {
  const bytes = data(PART * 2 + 1000, 2);
  const { stub, path, open } = await setup(t, bytes);
  const token = await pause(await open(), path, stub);
  await writeFile(path, data(PART * 2 + 1000, 3));
  await assert.rejects((await open()).putFile(path, { partSize: PART, resume: token }), (error) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, "hash_mismatch");
    assert.equal((error.details as { reason?: string }).reason, "changed");
    return true;
  });
  assert.equal(stub.metadataOf(sha256Hex(bytes)), undefined);
  assert.equal(stub.knobs.composes, 0);
});

test("gs abandons an upload and removes its parts", async (t) => {
  const bytes = data(PART * 2 + 1000, 4);
  const { stub, path, open } = await setup(t, bytes);
  const store = await open();
  const token = await pause(store, path, stub);
  assert.ok(stub.partNames().length >= 1);
  assert.equal(await store.abandonUpload!(token), true);
  assert.deepEqual(stub.partNames(), []);
});
