import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { Miniflare } from "miniflare";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createR2Adapter, type R2BucketBinding } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import {
  type BlobStore,
  type CredentialAnswer,
  type CredentialSource,
  openBlobStore,
  openFiles,
} from "../src/core.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { createS3Stub, type S3Stub } from "./helpers/s3-stub.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const source = (answer: CredentialAnswer): CredentialSource[] => [
  { name: "test", resolve: async () => answer },
];
const s3Key: CredentialAnswer = {
  kind: "key",
  id: "AKIASTUBKEYID0123456",
  secret: "stub/Secret+Key/ThatMustNeverAppear0123456789",
};
const R2_QUERY = "?endpoint=https://acct.r2.cloudflarestorage.com&region=auto";

interface Opened {
  store: BlobStore;
  /** Fetches a signed link against the stand-in that serves it. */
  send?: typeof fetch;
  s3?: S3Stub;
}

const s3Backend = (profile: "aws" | "r2") => async (): Promise<Opened> => {
  const s3 = createS3Stub(profile, { keys: { [s3Key.id]: s3Key.secret } });
  const uri = `s3://bucket/pre/fix${profile === "r2" ? R2_QUERY : ""}`;
  const store = await openBlobStore(uri, {
    adapters: [createS3Adapter({ requestHandler: s3 })],
    credentialSources: source(s3Key),
  });
  return { store, send: s3.fetch, s3 };
};

const backends: [string, (t: TestContext) => Promise<Opened>][] = [
  ["memory", async () => ({ store: await openBlobStore("memory:") })],
  [
    "file",
    async (t) => {
      const root = await tempDir("erasure");
      t.after(() => cleanup(root));
      return { store: await openBlobStore(pathToFileURL(root).href, { adapters: [fileAdapter] }) };
    },
  ],
  ["s3 aws", s3Backend("aws")],
  ["s3 r2", s3Backend("r2")],
  [
    "az",
    async (t) => {
      const stub = await azStub(t);
      const store = await openBlobStore("az://account/container/pre", {
        adapters: [createAzAdapter(stub.transport)],
        credentialSources: source({
          kind: "accountKey",
          accountKey: Buffer.alloc(32, 42).toString("base64"),
          identity: "alice",
        }),
      });
      return { store, send: stub.fetch };
    },
  ],
  [
    "gs",
    async (t) => {
      const { adapter, knobs } = await gsStub(t);
      const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
      knobs.publicKeys.set(
        "test@example.invalid",
        createPublicKey(pair.privateKey).export({ format: "pem", type: "spki" }).toString(),
      );
      const store = await openBlobStore("gs://my-bucket/pre", {
        adapters: [adapter],
        credentialSources: source({
          kind: "serviceAccount",
          projectId: "gs-tests",
          clientEmail: "test@example.invalid",
          privateKey: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        }),
      });
      return { store, send: fetch };
    },
  ],
];

for (const [name, open] of backends) {
  test(`${name}: erase with keepWrittenWithinMs 0 deletes the blob, the entry and every link to it`, async (t) => {
    const { store, send } = await open(t);
    const files = openFiles(store);
    const data = bytes(`plain erase on ${name}`);
    const entry = await files.put(data, { name: "plain/one" });
    let url: string | undefined;
    if (store.share && send) {
      url = (await store.share(entry.hash, { expiresInS: 60 })).url;
      const read = await send(url);
      assert.equal(read.status, 200);
      assert.deepEqual(new Uint8Array(await read.arrayBuffer()), data);
    }
    assert.deepEqual(await files.erase(entry.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: true,
    });
    assert.equal(await store.has(entry.hash), false);
    await assert.rejects(store.get(entry.hash), { kind: "not_found" });
    await assert.rejects(files.get(entry.id), { kind: "not_found" });
    if (url && send) assert.equal((await send(url)).ok, false);
  });

  test(`${name}: bytes held by two entries survive until the last entry is erased`, async (t) => {
    const { store } = await open(t);
    const files = openFiles(store);
    const data = bytes(`shared on ${name}`);
    const first = await files.put(data, { name: "shared/a" });
    const second = await files.put(data, { name: "shared/b" });
    assert.equal(first.hash, second.hash);
    assert.deepEqual(await files.erase(first.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: false,
    });
    const left: string[] = [];
    for await (const ref of files.withHash(first.hash)) left.push(ref.id);
    assert.deepEqual(left, [second.id]);
    assert.deepEqual(new Uint8Array(await store.get(first.hash)), data);
    assert.deepEqual(await files.erase(second.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: true,
    });
    assert.equal(await store.has(first.hash), false);
  });
}

for (const [name, open] of backends) {
  test(`${name}: the default keeps a just-written blob, a second erase finds nothing, the follow-up removes it`, async (t) => {
    const { store } = await open(t);
    const files = openFiles(store);
    const entry = await files.put(bytes(`fresh ${name}`), { name: "fresh/one" });
    assert.deepEqual(await files.erase(entry.id), { removed: true, fileDeleted: false });
    assert.equal(await store.has(entry.hash), true);
    assert.deepEqual(await files.erase(entry.id), { removed: false, fileDeleted: false });
    assert.equal(await store.has(entry.hash), true);
    for await (const _ of files.withHash(entry.hash)) assert.fail("no entry is left");
    await sleep(20);
    const result = await store.removeIf?.(entry.hash, { notWrittenAfter: Date.now() });
    assert.equal(result?.status, "removed");
    assert.equal(await store.has(entry.hash), false);
  });

  test(`${name}: a follow-up cutoff before a newer put of the same bytes keeps the blob`, async (t) => {
    const { store } = await open(t);
    const files = openFiles(store);
    const data = bytes(`newer ${name}`);
    const entry = await files.put(data, { name: "newer/one" });
    await files.erase(entry.id);
    // S3 and Azure report write times in whole seconds, so the newer put must land a second later.
    const gap = name === "memory" || name === "file" ? 20 : 1100;
    await sleep(20);
    const cutoff = Date.now();
    await sleep(gap);
    await files.put(data, { name: "newer/two" });
    assert.deepEqual(await store.removeIf?.(entry.hash, { notWrittenAfter: cutoff }), {
      status: "kept",
      reason: "newer",
    });
    assert.equal(await store.has(entry.hash), true);
  });

  test(`${name}: a put in flight for the same bytes keeps the blob and completes`, async (t) => {
    const { store } = await open(t);
    const files = openFiles(store);
    const data = bytes(`in flight ${name}`);
    const older = await files.put(data, { name: "flight/a" });
    await store.put(data, { refresh: true });
    assert.deepEqual(await files.erase(older.id), { removed: true, fileDeleted: false });
    const entry = await files.put(data, { name: "flight/b" });
    assert.equal((await files.get(entry.id)).hash, entry.hash);
    assert.deepEqual(new Uint8Array(await store.get(entry.hash)), data);
    assert.deepEqual(new Uint8Array(await store.get(older.hash)), data);
  });

  test(`${name}: keepWrittenWithinMs 0 deletes a blob whose put is still in flight`, async (t) => {
    const { store } = await open(t);
    const files = openFiles(store);
    const data = bytes(`unsafe ${name}`);
    const older = await files.put(data, { name: "unsafe/a" });
    await store.put(data, { refresh: true });
    assert.deepEqual(await files.erase(older.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: true,
    });
    assert.equal(await store.has(older.hash), false);
  });
}

test("s3 aws: an unused upload link stores the bytes again until the closing step, and expires", async () => {
  const { store, s3 } = await s3Backend("aws")();
  assert.ok(s3 && store.uploadLink && store.removeIf);
  const files = openFiles(store);
  const data = bytes("upload link after erase");
  const entry = await files.put(data, { name: "link/one" });
  const link = await store.uploadLink(entry.hash, { size: data.length, expiresInS: 60 });
  const short = await store.uploadLink(entry.hash, { size: data.length, expiresInS: 1 });
  await files.erase(entry.id, { keepWrittenWithinMs: 0 });
  assert.equal(await store.has(entry.hash), false);
  const put = (url: string, headers: Record<string, string>) =>
    s3.fetch(url, { method: "PUT", headers, body: data });
  const stored = await put(link.url, link.headers);
  assert.equal(stored.ok, true, await stored.text());
  assert.equal(await store.has(entry.hash), true);
  assert.equal(
    (await store.removeIf(entry.hash, { notWrittenAfter: Date.now() })).status,
    "removed",
  );
  assert.equal(await store.has(entry.hash), false);
  await sleep(2200);
  assert.equal((await put(short.url, short.headers)).ok, false);
  assert.equal(await store.has(entry.hash), false);
});

test("r2 binding: files are unsupported and a blob is erased by hash", async (t) => {
  const mf = new Miniflare({
    telemetry: { enabled: false },
    cf: false,
    workers: [
      {
        config: {
          name: "erasure",
          compatibilityDate: "2026-01-01",
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm",
                contents: "export default {fetch(){return new Response('')}}",
              },
            },
          },
          env: { BUCKET: { type: "r2" } },
        },
      },
    ],
  });
  t.after(() => mf.dispose());
  const bucket = (await mf.getR2Bucket("BUCKET")) as unknown as R2BucketBinding;
  const store = await openBlobStore("r2://erasure/run", { adapters: [createR2Adapter(bucket)] });
  await assert.rejects(openFiles(store).put(bytes("x"), { name: "n" }), { kind: "unsupported" });
  const hash = await store.put(bytes("binding blob"));
  assert.equal(await store.has(hash), true);
  assert.deepEqual(await store.removeIf?.(hash, { notWrittenAfter: Date.now() }), {
    status: "removed",
  });
  assert.equal(await store.has(hash), false);
  await assert.rejects(store.get(hash), { kind: "not_found" });
});
