import assert from "node:assert/strict";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import {
  type BlobStore,
  type CredentialSource,
  STORE_OPERATIONS,
  type StoreOperation,
  StoreRegistry,
} from "../src/blob-store.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { createS3Stub, type S3Profile } from "./helpers/s3-stub.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

const source = (operations?: StoreOperation[]): CredentialSource => ({
  name: "keys",
  resolve: async () => ({
    kind: "key",
    id: "AKIASTUBKEYID0123456",
    secret: "stub/Secret+Key/ThatMustNeverAppear0123456789",
    ...(operations ? { operations } : {}),
  }),
});

const uriFor = (profile: S3Profile) =>
  profile === "aws"
    ? "s3://bucket/pre/fix"
    : "s3://bucket/pre/fix?endpoint=https://acct.r2.cloudflarestorage.com&region=auto";

async function operationsOf(store: BlobStore) {
  return (await store.describe()).operations;
}

async function rejectedForbidden(run: Promise<unknown>): Promise<void> {
  await assert.rejects(run, (e: { kind?: string }) => e.kind === "forbidden");
}

for (const profile of ["aws", "r2"] as S3Profile[]) {
  const openS3 = async (operations?: StoreOperation[]) => {
    const stub = createS3Stub(profile);
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(createS3Adapter({ requestHandler: stub }))
      .registerCredentialSource(source(operations))
      .open(uriFor(profile));
    return { stub, store };
  };

  test(`${profile}: operations on a credential answer are learned by credential`, async () => {
    const { store } = await openS3(["get", "has"]);
    const ops = await operationsOf(store);
    for (const op of ["get", "has"] as const) {
      assert.deepEqual(ops[op], { state: "allowed", learnedBy: "credential" });
    }
    for (const op of ["put", "list", "remove"] as const) {
      assert.deepEqual(ops[op], { state: "denied", learnedBy: "credential" });
    }
    assert.deepEqual(ops.share, {
      state: "denied",
      learnedBy: "credential",
      maxExpiresInS: 604800,
    });
  });

  test(`${profile}: refused and successful calls are learned by probe`, async () => {
    const { stub, store } = await openS3(["get", "has"]);
    stub.fail("PutObject", "AccessDenied");
    await rejectedForbidden(store.put(enc("refused")));
    assert.deepEqual((await operationsOf(store)).put, { state: "denied", learnedBy: "probe" });

    const bytes = enc("planted");
    const hash = sha(bytes);
    stub.plant(`pre/fix/sha256/${hash}`, bytes);
    assert.deepEqual(await store.get(hash), bytes);
    assert.deepEqual((await operationsOf(store)).get, { state: "allowed", learnedBy: "probe" });

    for await (const _ of store.list?.() ?? []) {
      // draining the listing
    }
    assert.deepEqual((await operationsOf(store)).list, { state: "allowed", learnedBy: "probe" });
  });

  test(`${profile}: an answer without operations leaves them unknown until a call`, async () => {
    const { store } = await openS3();
    const before = await operationsOf(store);
    for (const op of STORE_OPERATIONS) {
      const expected = { state: "unknown", learnedBy: "adapter" };
      assert.deepEqual(
        before[op],
        op === "share" ? { ...expected, maxExpiresInS: 604800 } : expected,
      );
    }
    assert.equal(await store.has("0".repeat(64)), false);
    assert.deepEqual((await operationsOf(store)).has, { state: "allowed", learnedBy: "probe" });
  });
}

test("file: calls are learned by probe, a refusal wins over the folder probe", async () => {
  const dir = await tempDir("blob-learned-");
  dirs.push(dir);
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .registerCredentialSource(source(["get"]))
    .open(pathToFileURL(dir).href);

  const bytes = enc("learned");
  const hash = await store.put(bytes);
  assert.deepEqual(await store.get(hash), bytes);
  let ops = await operationsOf(store);
  assert.deepEqual(ops.put, { state: "allowed", learnedBy: "probe" });
  assert.deepEqual(ops.get, { state: "allowed", learnedBy: "probe" });
  for (const op of STORE_OPERATIONS) assert.notEqual(ops[op].learnedBy, "credential");

  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const file = join(dir, "sha256", hash);
  await chmod(file, 0o000);
  try {
    await rejectedForbidden(store.get(hash));
    ops = await operationsOf(store);
    assert.deepEqual(ops.get, { state: "denied", learnedBy: "probe" });
  } finally {
    await chmod(file, 0o600);
  }
  assert.deepEqual(await store.get(hash), bytes);
  assert.deepEqual((await operationsOf(store)).get, { state: "allowed", learnedBy: "probe" });
});
