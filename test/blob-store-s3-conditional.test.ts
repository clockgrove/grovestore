import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  type BlobStore,
  type CredentialSource,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { createS3Stub, type S3Profile, type S3Stub } from "./helpers/s3-stub.ts";

const MIB = 1024 * 1024;
const PROFILES: S3Profile[] = ["aws", "r2"];

const keySource: CredentialSource = {
  name: "keys",
  resolve: async () => ({
    kind: "key",
    id: "AKIASTUBKEYID0123456",
    secret: "stub/Secret+Key/0123456789",
  }),
};

const uriFor = (profile: S3Profile, option: string | undefined) => {
  const params =
    profile === "aws" ? [] : ["endpoint=https://acct.r2.cloudflarestorage.com", "region=auto"];
  if (option !== undefined) params.push(`conditionalWrites=${option}`);
  return `s3://bucket/pre/fix${params.length ? `?${params.join("&")}` : ""}`;
};

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const objectKey = (hash: string) => `pre/fix/sha256/${hash}`;

function data(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const stream = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();

async function open(
  profile: S3Profile,
  option: string | undefined,
  rejects = true,
): Promise<{ stub: S3Stub; store: BlobStore }> {
  const stub = createS3Stub(profile);
  stub.rejectConditionalWrites = rejects;
  const registry = new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource(keySource);
  return { stub, store: await registry.open(uriFor(profile, option)) };
}

async function failure(run: Promise<unknown>): Promise<StoreError> {
  try {
    await run;
  } catch (error) {
    assert.ok(error instanceof StoreError, `expected a StoreError, got ${String(error)}`);
    return error;
  }
  throw new assert.AssertionError({ message: "expected a rejection" });
}

for (const profile of PROFILES) {
  test(`${profile}: a default store cannot write to a service that answers 501 to if-none-match`, async () => {
    const { store } = await open(profile, undefined);
    const error = await failure(store.put(data(64, 1)));
    assert.equal(error.kind, "unavailable");
    assert.equal((error.details as { status?: number }).status, 501);
  });

  test(`${profile}: conditionalWrites=false writes small and multipart blobs without if-none-match`, async () => {
    const { store, stub } = await open(profile, "false");
    const small = data(1000, 2);
    const smallHash = await store.put(small);
    assert.ok(stub.objects.has(objectKey(smallHash)));
    assert.deepEqual(await store.get(smallHash), small);

    const big = data(12 * MIB, 3);
    const bigHash = sha(big);
    await store.putStream(bigHash, stream(big), { size: big.length });
    assert.deepEqual(await store.get(bigHash), big);
    assert.ok(stub.calls("CreateMultipartUpload").length > 0);
    for (const operation of ["PutObject", "CompleteMultipartUpload"]) {
      assert.ok(stub.calls(operation).length > 0, operation);
      for (const request of stub.calls(operation)) {
        assert.equal(request.headers["if-none-match"], undefined, operation);
      }
    }
  });

  test(`${profile}: conditionalWrites=false leaves a held blob in place`, async () => {
    const { store, stub } = await open(profile, "false");
    for (const length of [1000, 12 * MIB]) {
      const bytes = data(length, 4);
      const hash = sha(bytes);
      await store.putStream(hash, stream(bytes), { size: bytes.length });
      const before = stub.objects.get(objectKey(hash));
      assert.ok(before);
      const snapshot = { etag: before.etag, modified: before.modified, bytes: before.bytes };
      stub.requests.length = 0;
      await store.putStream(hash, stream(bytes), { size: bytes.length });
      assert.equal(stub.calls("PutObject").length, 0);
      assert.equal(stub.calls("CreateMultipartUpload").length, 0);
      const after = stub.objects.get(objectKey(hash));
      assert.ok(after);
      assert.equal(after.etag, snapshot.etag);
      assert.equal(after.modified.getTime(), snapshot.modified.getTime());
      assert.deepEqual(after.bytes, snapshot.bytes);
    }
  });

  test(`${profile}: conditionalWrites=false reports a held object of another size as damaged`, async () => {
    const { store, stub } = await open(profile, "false");
    const bytes = data(500, 5);
    const hash = sha(bytes);
    stub.plant(objectKey(hash), data(300, 6));
    const planted = stub.objects.get(objectKey(hash));
    assert.ok(planted);
    const before = { etag: planted.etag, bytes: planted.bytes };
    const error = await failure(store.putStream(hash, stream(bytes), { size: bytes.length }));
    assert.equal(error.kind, "hash_mismatch");
    assert.equal(stub.calls("PutObject").length, 0);
    const after = stub.objects.get(objectKey(hash));
    assert.equal(after?.etag, before.etag);
    assert.deepEqual(after?.bytes, before.bytes);
  });

  test(`${profile}: conditionalWrites=false fails the put when the HEAD of a held blob fails`, async () => {
    for (const fault of ["503", "403"] as const) {
      const { store, stub } = await open(profile, "false");
      const bytes = data(700, 8);
      const hash = await store.put(bytes);
      const held = stub.objects.get(objectKey(hash));
      assert.ok(held);
      const before = { etag: held.etag, modified: held.modified.getTime() };
      stub.requests.length = 0;
      if (fault === "403") stub.fail("HeadObject", "AccessDenied");
      else for (let i = 0; i < 5; i++) stub.script("HeadObject", { status: 503, code: "SlowDown" });
      const error = await failure(store.putStream(hash, stream(bytes), { size: bytes.length }));
      assert.equal(error.kind, fault === "403" ? "forbidden" : "unavailable", fault);
      assert.equal(stub.calls("PutObject").length, 0, fault);
      assert.equal(stub.calls("CreateMultipartUpload").length, 0, fault);
      const after = stub.objects.get(objectKey(hash));
      assert.equal(after?.etag, before.etag, fault);
      assert.equal(after?.modified.getTime(), before.modified, fault);
    }
  });

  test(`${profile}: conditionalWrites=true still sends if-none-match`, async () => {
    const { store, stub } = await open(profile, "true", false);
    await store.put(data(100, 7));
    const [request] = stub.calls("PutObject");
    assert.equal(request?.headers["if-none-match"], "*");
  });

  test(`${profile}: conditionalWrites rejects a value that is not true or false`, async () => {
    const error = await failure(open(profile, "yes"));
    assert.equal(error.kind, "invalid_input");
    assert.match(error.message, /conditionalWrites option is true or false/);
  });

  test(`${profile}: the store suite passes against a 501 service with conditionalWrites=false`, async () => {
    const stub = createS3Stub(profile);
    stub.rejectConditionalWrites = true;
    const report = await runStoreSuite({
      adapter: createS3Adapter({ requestHandler: stub }),
      uri: uriFor(profile, "false"),
      credentialSources: [keySource],
      place: async (hash, bytes) => stub.plant(objectKey(hash), bytes),
      fetch: stub.fetch,
    });
    const detail = report.checks.map((c) => `${c.name}: ${c.status} ${c.error ?? ""}`).join("\n");
    assert.equal(report.passed, true, detail);
  });
}
