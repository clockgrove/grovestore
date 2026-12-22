import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { contentDispositionFor } from "../src/blob-store-core.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { createS3Stub, type S3Profile, type S3Stub } from "./helpers/s3-stub.ts";

const PROFILES: S3Profile[] = ["aws", "r2"];
const STORE = "s3://bucket/pre/fix";
const NAME = 'résumé "final"\r\n.pdf';
const BYTES = new Uint8Array([1, 2, 3, 4, 5, 250]);

function share(store: BlobStore, hash: string, options: object) {
  assert.ok(store.share, "the store can share");
  return store.share(hash, options as Parameters<NonNullable<BlobStore["share"]>>[1]);
}

async function open(profile: S3Profile): Promise<{ stub: S3Stub; store: BlobStore; hash: string }> {
  const stub = createS3Stub(profile);
  const registry = new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource({
      name: "keys",
      resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub/Secret+Key" }),
    });
  const uri =
    profile === "aws"
      ? STORE
      : `${STORE}?endpoint=https://acct.r2.cloudflarestorage.com&region=auto`;
  const store = await registry.open(uri);
  const hash = createHash("sha256").update(BYTES).digest("hex");
  stub.plant(`pre/fix/sha256/${hash}`, BYTES);
  return { stub, store, hash };
}

for (const profile of PROFILES) {
  test(`${profile}: a link carries the content type and disposition and answers with them`, async () => {
    const { stub, store, hash } = await open(profile);
    const link = await share(store, hash, {
      expiresInS: 60,
      contentType: "image/png",
      fileName: NAME,
      disposition: "attachment",
    });
    const url = new URL(link.url);
    assert.equal(url.searchParams.get("response-content-type"), "image/png");
    const expected = contentDispositionFor("attachment", NAME);
    assert.equal(url.searchParams.get("response-content-disposition"), expected);
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
    const response = await stub.fetch(link.url);
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), BYTES);
    assert.equal(response.headers.get("content-type"), "image/png");
    const disposition = response.headers.get("content-disposition") ?? "";
    assert.equal(disposition, expected);
    assert.doesNotMatch(disposition, /[\r\n]/);
    assert.doesNotMatch(disposition, /[^\x20-\x7e]/);
  });

  test(`${profile}: inline alone answers inline`, async () => {
    const { stub, store, hash } = await open(profile);
    const link = await share(store, hash, { expiresInS: 60, disposition: "inline" });
    const response = await stub.fetch(link.url);
    assert.equal(response.headers.get("content-disposition"), "inline");
  });

  test(`${profile}: a plain share signs no response parameters`, async () => {
    const { store, hash } = await open(profile);
    const link = await share(store, hash, { expiresInS: 60 });
    const names = [...new URL(link.url).searchParams.keys()];
    assert.deepEqual(
      names.filter((n) => n.startsWith("response-")),
      [],
    );
  });

  test(`${profile}: an unknown option is invalid_input and sends nothing`, async () => {
    const { stub, store, hash } = await open(profile);
    const before = stub.requests.length;
    await assert.rejects(
      share(store, hash, { expiresInS: 60, bogus: 1 }),
      (error: unknown) => error instanceof StoreError && error.kind === "invalid_input",
    );
    assert.equal(stub.requests.length, before);
  });
}
