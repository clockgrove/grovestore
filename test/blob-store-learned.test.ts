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
  StoreError,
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
    assert.deepEqual(ops.put, {
      state: "denied",
      learnedBy: "credential",
      resumes: true,
      removesParts: true,
    });
    assert.deepEqual(ops.remove, { state: "denied", learnedBy: "credential" });
    assert.deepEqual(ops.list, { state: "denied", learnedBy: "credential", resumes: true });
    for (const op of ["share", "upload"] as const) {
      assert.deepEqual(ops[op], {
        state: "denied",
        learnedBy: "credential",
        maxExpiresInS: 604800,
      });
    }
  });

  test(`${profile}: refused and successful calls are learned by probe`, async () => {
    const { stub, store } = await openS3(["get", "has"]);
    stub.fail("PutObject", "AccessDenied");
    await rejectedForbidden(store.put(enc("refused")));
    assert.deepEqual((await operationsOf(store)).put, {
      state: "denied",
      learnedBy: "probe",
      resumes: true,
      removesParts: true,
    });

    const bytes = enc("planted");
    const hash = sha(bytes);
    stub.plant(`pre/fix/sha256/${hash}`, bytes);
    assert.deepEqual(await store.get(hash), bytes);
    assert.deepEqual((await operationsOf(store)).get, { state: "allowed", learnedBy: "probe" });

    for await (const _ of store.list?.() ?? []) {
      // draining the listing
    }
    assert.deepEqual((await operationsOf(store)).list, {
      state: "allowed",
      learnedBy: "probe",
      resumes: true,
    });
  });

  test(`${profile}: a guarded delete refusal supersedes a successful deletion`, async () => {
    const { stub, store } = await openS3();
    assert.ok(store.removeIf);
    const bytes = enc("guarded");
    const hash = sha(bytes);
    const key = `pre/fix/sha256/${hash}`;
    const condition = { notWrittenAfter: Number.MAX_SAFE_INTEGER };
    stub.plant(key, bytes);
    assert.deepEqual(await store.removeIf(hash, condition), { status: "removed" });
    assert.deepEqual((await operationsOf(store)).remove, { state: "allowed", learnedBy: "probe" });
    stub.plant(key, bytes);
    stub.fail("DeleteObject", "AccessDenied");
    await rejectedForbidden(store.removeIf(hash, condition));
    assert.deepEqual((await operationsOf(store)).remove, { state: "denied", learnedBy: "probe" });
    assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: 0 }), {
      status: "kept",
      reason: "newer",
    });
    assert.deepEqual((await operationsOf(store)).remove, { state: "denied", learnedBy: "probe" });
  });

  test(`${profile}: an answer without operations leaves them unknown until a call`, async () => {
    const { store } = await openS3();
    const before = await operationsOf(store);
    for (const op of STORE_OPERATIONS) {
      const expected = { state: "unknown", learnedBy: "adapter" };
      assert.deepEqual(
        before[op],
        op === "share" || op === "upload"
          ? { ...expected, maxExpiresInS: 604800 }
          : op === "list"
            ? { ...expected, resumes: true }
            : op === "put"
              ? { ...expected, resumes: true, removesParts: true }
              : expected,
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

test("guarded methods alone implement list and remove and learn their permissions", async () => {
  const dir = await tempDir("blob-guarded-");
  dirs.push(dir);
  let denyList = false;
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter({
      scheme: "file",
      async open(uri, context) {
        const backend = await fileAdapter.open(uri, context);
        delete backend.list;
        delete backend.remove;
        const removeIf = backend.removeIf;
        assert.ok(removeIf);
        backend.removeIf = async (hash, condition) => {
          if (denyList)
            throw new StoreError("forbidden", "list denied", { details: { operation: "list" } });
          return removeIf.call(backend, hash, condition);
        };
        return backend;
      },
    })
    .open(pathToFileURL(dir).href);
  const before = await operationsOf(store);
  for (const op of ["list", "remove"] as const) assert.notEqual(before[op].state, "unsupported");
  assert.ok(store.listEntries && store.removeIf);
  const hash = await store.put(enc("guarded only"));
  for await (const entry of store.listEntries()) assert.equal(entry.hash, hash);
  const condition = { notWrittenAfter: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(await store.removeIf(hash, condition), { status: "removed" });
  const after = await operationsOf(store);
  assert.deepEqual(after.list, { state: "allowed", learnedBy: "probe", resumes: true });
  assert.deepEqual(after.remove, { state: "allowed", learnedBy: "probe" });
  denyList = true;
  await rejectedForbidden(store.removeIf(hash, condition));
  const denied = await operationsOf(store);
  assert.deepEqual(denied.list, { state: "denied", learnedBy: "probe", resumes: true });
  assert.deepEqual(denied.remove, after.remove);
});
