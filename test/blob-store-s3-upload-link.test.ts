import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { type BlobStore, type CredentialSource, StoreRegistry } from "../src/blob-store.ts";
import { createS3Adapter, s3Adapter } from "../src/blob-store-s3.ts";
import { createS3Stub, type S3Profile } from "./helpers/s3-stub.ts";
import { startVersityGateway, type VersityGateway } from "./helpers/versitygw.ts";

const KEY_ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/0123456789";
const PROFILES: S3Profile[] = ["aws", "r2"];

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const keySource = (id: string, secret: string, expiresAt?: Date): CredentialSource => ({
  name: "keys",
  resolve: async () => ({ kind: "key", id, secret, ...(expiresAt ? { expiresAt } : {}) }),
});

function data(length: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

async function uploadLinkFlow(
  t: { diagnostic(message: string): void },
  store: BlobStore,
  send: typeof fetch,
  seed: number,
) {
  assert.ok(store.uploadLink);
  const bytes = data(500, seed);
  const hash = sha(bytes);
  const link = await store.uploadLink(hash, { size: bytes.length, expiresInS: 600 });
  assert.equal(link.method, "PUT");
  assert.equal(link.expiresInS, 600);
  assert.equal("limitedBy" in link, false);
  const go = (body: Uint8Array | undefined, headers: Record<string, string> = link.headers) =>
    send(link.url, { method: link.method, headers, body });

  const short = await go(bytes.subarray(0, bytes.length - 1));
  assert.equal(short.status, 403, "a body of another size is refused");
  const other = data(bytes.length, seed + 1);
  const wrong = await go(other);
  assert.equal(wrong.status, 400, "a body of other bytes is refused");
  const bare = await go(bytes, {});
  assert.equal(bare.ok, false, "a request without the headers is refused");
  assert.equal(await store.has(hash), false);
  t.diagnostic("acceptance 2: another size and other bytes are refused and store nothing");

  const good = await go(bytes);
  assert.equal(good.ok, true, await good.text());
  assert.deepEqual(new Uint8Array(await store.get(hash)), bytes);
  t.diagnostic("acceptance 1: the link stores the blob under its key");

  const again = await go(bytes);
  assert.equal(again.status, 412);
  const held = data(321, seed + 2);
  const heldHash = await store.put(held);
  const overwrite = await store.uploadLink(heldHash, { size: held.length, expiresInS: 60 });
  const refused = await send(overwrite.url, {
    method: "PUT",
    headers: overwrite.headers,
    body: held,
  });
  assert.equal(refused.status, 412);
  assert.deepEqual(new Uint8Array(await store.get(heldHash)), held);
  t.diagnostic("acceptance 2: a blob the store holds cannot be overwritten through a link");
}

for (const profile of PROFILES) {
  const open = async (
    params: string[] = [],
    source: CredentialSource = keySource(KEY_ID, SECRET),
  ) => {
    const stub = createS3Stub(profile, { keys: { [KEY_ID]: SECRET } });
    const all =
      profile === "aws"
        ? params
        : ["endpoint=https://acct.r2.cloudflarestorage.com", "region=auto", ...params];
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(createS3Adapter({ requestHandler: stub }))
      .registerCredentialSource(source)
      .open(`s3://bucket/pre/fix${all.length ? `?${all.join("&")}` : ""}`);
    return { stub, store };
  };

  test(`${profile}: an upload link stores the blob and refuses another size, other bytes and an overwrite`, async (t) => {
    const { stub, store } = await open();
    const before = stub.requests.length;
    await uploadLinkFlow(t, store, stub.fetch, 1);
    assert.ok(stub.requests.length > before);
  });

  test(`${profile}: the link signs content-length, host, if-none-match and the sha256 checksum only`, async () => {
    const { stub, store } = await open();
    assert.ok(store.uploadLink);
    const count = stub.requests.length;
    const bytes = data(40, 2);
    const link = await store.uploadLink(sha(bytes), { size: 40, expiresInS: 300 });
    assert.equal(stub.requests.length, count, "the link needs no request");
    const url = new URL(link.url);
    assert.equal(
      url.searchParams.get("X-Amz-SignedHeaders"),
      "content-length;host;if-none-match;x-amz-checksum-sha256",
    );
    assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
    assert.equal(url.pathname.endsWith(`/pre/fix/sha256/${sha(bytes)}`), true);
    for (const name of url.searchParams.keys()) {
      assert.equal(/^x-amz-(checksum-|sdk-checksum)/i.test(name), false, name);
    }
    assert.deepEqual(link.headers, {
      "if-none-match": "*",
      "x-amz-checksum-sha256": Buffer.from(sha(bytes), "hex").toString("base64"),
    });
    console.log(profile, link.url.replace(/Signature=\w+/, "Signature=..."));
  });

  test(`${profile}: describe reports upload with seven days; conditionalWrites=false has no link`, async () => {
    const { store } = await open();
    const { upload } = (await store.describe()).operations;
    assert.notEqual(upload.state, "unsupported");
    assert.equal(upload.maxExpiresInS, 604800);
    const off = (await open(["conditionalWrites=false"])).store;
    assert.equal(off.uploadLink, undefined);
    assert.equal((await off.describe()).operations.upload.state, "unsupported");
  });

  test(`${profile}: a credential that ends sooner than the link limits it`, async () => {
    const expiresAt = new Date(Date.now() + 120_000);
    const { store } = await open([], keySource(KEY_ID, SECRET, expiresAt));
    assert.ok(store.uploadLink);
    const link = await store.uploadLink("a".repeat(64), { size: 5, expiresInS: 3600 });
    assert.equal(link.limitedBy, "credential");
    assert.ok(link.expiresInS <= 120 && link.expiresInS >= 100);
    assert.equal(new URL(link.url).searchParams.get("X-Amz-Expires"), String(link.expiresInS));
  });

  test(`${profile}: a link signed with another secret is refused`, async () => {
    const { stub, store } = await open([], keySource(KEY_ID, "another/secret"));
    assert.ok(store.uploadLink);
    const bytes = data(20, 5);
    const link = await store.uploadLink(sha(bytes), { size: 20, expiresInS: 60 });
    const answer = await stub.fetch(link.url, {
      method: "PUT",
      headers: link.headers,
      body: bytes,
    });
    assert.equal(answer.status, 403);
  });
}

let gateway: VersityGateway;
before(
  async () => {
    gateway = await startVersityGateway();
  },
  { timeout: 120000 },
);
after(async () => {
  await gateway?.stop();
});

test("versitygw: an upload link stores the blob and refuses another size, other bytes and an overwrite", async (t) => {
  await gateway.bucket("uplink");
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(s3Adapter)
    .registerCredentialSource(keySource(gateway.accessKey, gateway.secretKey))
    .open(
      `s3://uplink/up?endpoint=${encodeURIComponent(gateway.endpoint)}&region=us-east-1&forcePathStyle=true`,
    );
  await uploadLinkFlow(t, store, fetch, 3);
});
