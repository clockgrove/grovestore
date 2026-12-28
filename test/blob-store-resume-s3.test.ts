import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  type BlobStore,
  type CredentialSource,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { expectedHash as sha, uploadBytes as data, pausedToken } from "./helpers/store-fixture.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { createS3Stub, type S3Profile, type S3Stub } from "./helpers/s3-stub.ts";

const MIB = 1024 * 1024;
const PROFILES: S3Profile[] = ["aws", "r2"];
const ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/0123456789";

const keySource: CredentialSource = {
  name: "keys",
  resolve: async () => ({ kind: "key", id: ID, secret: SECRET }),
};

const uriFor = (profile: S3Profile) =>
  `s3://bucket/pre/fix${profile === "aws" ? "" : "?endpoint=https://acct.r2.cloudflarestorage.com&region=auto"}`;

// Each call is a fresh registry, as a later process would have.
const openStore = (profile: S3Profile, stub: S3Stub): Promise<BlobStore> =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource(keySource)
    .open(uriFor(profile));

const partNumbers = (stub: S3Stub) =>
  stub.calls("UploadPart").map((request) => Number(request.query.partNumber));

async function paused(profile: S3Profile, path: string) {
  const stub = createS3Stub(profile);
  const store = await openStore(profile, stub);
  const controller = new AbortController();
  const handle = stub.handle.bind(stub);
  stub.handle = async (request, options) => {
    const answer = await handle(request, options);
    if (stub.calls("UploadPart").length === 1) controller.abort(new Error("paused"));
    return answer;
  };

  const token = await pausedToken(store, path, 5 * MIB, controller.signal);
  stub.handle = handle;
  return { stub, token };
}

for (const profile of PROFILES) {
  for (const method of ["put", "putFile"] as const) {
    test(`${profile}: ${method} reports a blob deleted after a 412 and suggests a retry`, async (t) => {
      const stub = createS3Stub(profile);
      const store = await openStore(profile, stub);
      const bytes = data(500, 7);
      const operation = method === "put" ? "PutObject" : "CompleteMultipartUpload";
      stub.script(operation, { status: 412, code: "PreconditionFailed" });
      const upload = async () => {
        if (method === "put") return store.put(bytes);
        const dir = await tempDir("resume-s3");
        t.after(() => cleanup(dir));
        const path = join(dir, "file.bin");
        await writeFile(path, bytes);
        return store.putFile(path, { onResumeToken: () => {} });
      };
      await assert.rejects(upload(), (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, "not_found");
        assert.equal(error.details.status, 404);
        assert.match(error.message, /retry/i);
        assert.doesNotMatch(error.message, /damaged|remove/i);
        return true;
      });
      assert.equal(stub.calls(operation)[0]?.status, 412);
      assert.equal(stub.calls("HeadObject").at(-1)?.status, 404);
    });
  }

  test(`${profile}: resumable putFile reports a different size after a 412`, async (t) => {
    const stub = createS3Stub(profile);
    const store = await openStore(profile, stub);
    const dir = await tempDir("resume-s3");
    t.after(() => cleanup(dir));
    const path = join(dir, "file.bin");
    const bytes = data(500, 7);
    await writeFile(path, bytes);
    await assert.rejects(
      store.putFile(path, {
        onResumeToken: () => stub.plant(`pre/fix/sha256/${sha(bytes)}`, bytes.subarray(1)),
      }),
      (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, "hash_mismatch");
        assert.equal(error.details.status, 412);
        assert.equal(error.details.size, 500);
        assert.equal(error.details.actualSize, 499);
        return true;
      },
    );
    assert.equal(stub.calls("CompleteMultipartUpload")[0]?.status, 412);
  });

  test(`${profile}: a paused upload continues in a new store with only the missing parts`, async () => {
    const dir = await tempDir("resume-s3");
    try {
      const bytes = data(11 * MIB, 1);
      const path = join(dir, "file.bin");
      await writeFile(path, bytes);
      const first = await paused(profile, path);
      const operations = (await (await openStore(profile, first.stub)).describe()).operations.put;
      assert.equal(operations.resumes, true);
      assert.equal(operations.removesParts, true);
      assert.deepEqual(partNumbers(first.stub), [1]);
      assert.ok(first.token.length < 300);
      assert.ok(!first.token.includes(ID) && !first.token.includes(SECRET));
      JSON.parse(first.token);
      assert.equal(first.stub.objects.size, 0);
      first.stub.requests.length = 0;

      const store = await openStore(profile, first.stub);
      const hash = await store.putFile(path, { resume: first.token });
      assert.equal(hash, sha(bytes));
      assert.deepEqual(partNumbers(first.stub), [2, 3]);
      assert.equal(first.stub.calls("CreateMultipartUpload").length, 0);
      assert.deepEqual(await store.get(hash), bytes);
    } finally {
      await cleanup(dir);
    }
  });

  test(`${profile}: a file changed before continuing fails changed and stores nothing`, async () => {
    const dir = await tempDir("resume-s3");
    try {
      const bytes = data(11 * MIB, 2);
      const path = join(dir, "file.bin");
      await writeFile(path, bytes);
      const { stub, token } = await paused(profile, path);
      const other = bytes.slice();
      other[7] = (other[7] ?? 0) ^ 1;
      await writeFile(path, other);
      const store = await openStore(profile, stub);
      await assert.rejects(store.putFile(path, { resume: token }), (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, "hash_mismatch");
        assert.equal(error.details.reason, "changed");
        return true;
      });
      assert.equal(stub.objects.size, 0);

      await writeFile(path, bytes.slice(0, 11 * MIB - 1));
      await assert.rejects(store.putFile(path, { resume: token }), /changed/);
      assert.equal(stub.objects.size, 0);
    } finally {
      await cleanup(dir);
    }
  });

  test(`${profile}: abandonUpload aborts the upload and removes its parts`, async () => {
    const dir = await tempDir("resume-s3");
    try {
      const path = join(dir, "file.bin");
      await writeFile(path, data(11 * MIB, 3));
      const { stub, token } = await paused(profile, path);
      assert.equal(stub.uploads.size, 1);
      const store = await openStore(profile, stub);
      assert.equal(await store.abandonUpload?.(token), true);
      assert.equal(stub.calls("AbortMultipartUpload").length, 1);
      assert.equal(stub.uploads.size, 0);
      assert.equal(await store.abandonUpload?.(token), true);
    } finally {
      await cleanup(dir);
    }
  });
}
