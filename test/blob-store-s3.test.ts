import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import * as nodeModule from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  type BlobStore,
  type CredentialAnswer,
  type CredentialSource,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { expectedHash as sha, uploadBytes as data } from "./helpers/store-fixture.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { createS3Stub, type S3Profile, type S3Stub } from "./helpers/s3-stub.ts";

const KEY_ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/ThatMustNeverAppear0123456789";
const TOKEN = "stub-session-token-0123456789";
const STORE = "s3://bucket/pre/fix";
const PROFILES: S3Profile[] = ["aws", "r2"];
const MIB = 1024 * 1024;

const uriFor = (profile: S3Profile) =>
  profile === "aws" ? STORE : `${STORE}?endpoint=https://acct.r2.cloudflarestorage.com&region=auto`;

const objectKey = (hash: string) => `pre/fix/sha256/${hash}`;

const keySource = (
  answer: Partial<Extract<CredentialAnswer, { kind: "key" }>> = {},
): CredentialSource => ({
  name: "keys",
  resolve: async () => ({ kind: "key", id: KEY_ID, secret: SECRET, ...answer }),
});

const stream = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();

async function open(
  profile: S3Profile,
  options: { source?: CredentialSource | null; stub?: S3Stub } = {},
): Promise<{ stub: S3Stub; store: BlobStore }> {
  const stub = options.stub ?? createS3Stub(profile);
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter(
    createS3Adapter({ requestHandler: stub }),
  );
  if (options.source !== null) registry.registerCredentialSource(options.source ?? keySource());
  return { stub, store: await registry.open(uriFor(profile)) };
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

const headerOf = (request: { headers: Record<string, string> }, name: string) =>
  request.headers[name];

test("R2 guards preserve fractional listing timestamps", async () => {
  const { store, stub } = await open("r2");
  assert.ok(store.listEntries && store.removeIf);
  const bytes = data(32, 1);
  const hash = sha(bytes);
  const key = objectKey(hash);
  stub.plant(key, bytes);
  const object = stub.objects.get(key);
  assert.ok(object);
  object.modified = new Date("2026-01-01T00:00:00.670Z");
  const entries = [];
  for await (const entry of store.listEntries()) entries.push(entry);
  const identity = entries[0]?.identity;
  assert.ok(identity);
  assert.equal(identity.modifiedAt, object.modified.getTime());
  assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: identity.modifiedAt - 170 }), {
    status: "kept",
    reason: "newer",
  });
  assert.deepEqual(await store.get(hash), bytes);
  assert.deepEqual(await store.removeIf(hash, { unchangedSince: identity }), { status: "removed" });
  assert.equal(
    stub.calls("DeleteObject")[0]?.headers["x-amz-if-match-last-modified-time"],
    undefined,
  );
});

test("directory bucket guards keep a same-ETag rewrite between LIST and DELETE", async () => {
  const stub = createS3Stub("aws");
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource(keySource())
    .open("s3://bucket--use1-az1--x-s3/pre/fix");
  assert.ok(store.removeIf);
  const bytes = data(32, 2);
  const hash = sha(bytes);
  const key = objectKey(hash);
  stub.plant(key, bytes);
  const object = stub.objects.get(key);
  assert.ok(object);
  const observed = object.modified;
  const handle = stub.handle.bind(stub);
  stub.handle = (request, options) => {
    if (request.method === "DELETE") object.modified = new Date(observed.getTime() + 1000);
    return handle(request, options);
  };
  assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: observed.getTime() }), {
    status: "kept",
    reason: "changed",
  });
  assert.equal(stub.calls("ListObjectsV2")[0]?.query.prefix, "pre/fix/sha256/");
  const headers = stub.calls("DeleteObject")[0]?.headers;
  assert.equal(headers?.["if-match"], object.etag);
  assert.equal(headers?.["x-amz-if-match-last-modified-time"], observed.toUTCString());
  assert.deepEqual(await store.get(hash), bytes);
});

test("directory buckets do not offer resuming a listing", async () => {
  const stub = createS3Stub("aws");
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource(keySource())
    .open("s3://bucket--use1-az1--x-s3/pre/fix");
  assert.ok(store.list);
  const list = store.list.bind(store);
  assert.equal((await store.describe()).operations.list.resumes, undefined);
  const error = await failure(
    (async () => {
      for await (const _ of list({ after: "0".repeat(64) }));
    })(),
  );
  assert.equal(error.kind, "unsupported");
});

test("guarded deletion surfaces OperationAborted conflicts", async () => {
  const { store, stub } = await open("aws");
  assert.ok(store.removeIf);
  const bytes = data(32, 3);
  const hash = sha(bytes);
  stub.plant(objectKey(hash), bytes);
  stub.script("DeleteObject", { status: 409, code: "OperationAborted" });
  const error = await failure(store.removeIf(hash, { notWrittenAfter: Date.now() }));
  assert.equal(error.kind, "unavailable");
  assert.equal(error.details.code, "OperationAborted");
  assert.deepEqual(await store.get(hash), bytes);
});

for (const profile of PROFILES) {
  test(`${profile}: a changed ETag between LIST and DELETE keeps the concurrent write`, async () => {
    for (const useCutoff of [true, false]) {
      const { store, stub } = await open(profile);
      assert.ok(store.listEntries && store.removeIf);
      const bytes = data(56, 7);
      const hash = sha(bytes);
      const key = objectKey(hash);
      stub.plant(key, data(56, 8));
      const entries = [];
      for await (const entry of store.listEntries()) entries.push(entry);
      const identity = entries[0]?.identity;
      assert.ok(identity);
      assert.equal(identity.etag, stub.objects.get(key)?.etag);
      assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: identity.modifiedAt - 1 }), {
        status: "kept",
        reason: "newer",
      });
      assert.equal(stub.calls("DeleteObject").length, 0);
      const handle = stub.handle.bind(stub);
      stub.handle = (request, options) => {
        if (request.method === "DELETE") stub.plant(key, bytes);
        return handle(request, options);
      };
      const condition = useCutoff
        ? { notWrittenAfter: identity.modifiedAt }
        : { unchangedSince: identity };
      assert.deepEqual(await store.removeIf(hash, condition), {
        status: "kept",
        reason: "changed",
      });
      assert.deepEqual(
        stub.calls("DeleteObject").map((r) => r.headers["if-match"]),
        [identity.etag],
      );
      assert.deepEqual(await store.get(hash), bytes);
    }
  });

  test(`${profile}: the s3 adapter passes the store suite through the stubbed transport`, async (t) => {
    const stub = createS3Stub(profile, { keys: { [KEY_ID]: SECRET } });
    const report = await runStoreSuite({
      adapter: createS3Adapter({ requestHandler: stub }),
      uri: uriFor(profile),
      credentialSources: [keySource()],
      place: async (hash, bytes) => stub.plant(objectKey(hash), bytes),
      fetch: stub.fetch,
    });
    const detail = report.checks.map((c) => `${c.name}: ${c.status} ${c.error ?? ""}`).join("\n");
    assert.equal(report.passed, true, detail);
    assert.deepEqual(report.skipped, ["put unsupported"]);
    t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
    assert.deepEqual(
      report.checks.filter((c) => c.status === "failed"),
      [],
    );
    const keyed = stub.requests.filter((r) => r.key !== "");
    assert.ok(keyed.length > 0);
    for (const request of keyed) assert.match(request.key, /^pre\/fix\/sha256\/[0-9a-f]{64}$/);
    const guardedKeys = stub
      .calls("DeleteObject")
      .filter((r) => r.headers["if-match"])
      .map((r) => r.key);
    assert.equal(guardedKeys.length, 1);
    const lists = stub.calls("ListObjectsV2");
    assert.ok(lists.some((list) => list.query.prefix === guardedKeys[0]));
    for (const list of lists) {
      if (list.query.prefix !== guardedKeys[0]) assert.equal(list.query.prefix, "pre/fix/sha256/");
    }
    assert.ok(stub.calls("PutObject").some((r) => r.status === 200));
  });

  test(`${profile}: writes send If-None-Match on PutObject and CompleteMultipartUpload only`, async () => {
    const { stub, store } = await open(profile);
    const small = data(1000, 1);
    await store.put(small);
    const [put] = stub.calls("PutObject");
    assert.equal(headerOf(put as never, "if-none-match"), "*");

    const big = data(6 * MIB, 2);
    const hash = sha(big);
    await store.putStream(hash, stream(big), { size: big.length });
    assert.equal(stub.calls("UploadPart").length, 2);
    assert.equal(stub.calls("CreateMultipartUpload").length, 1);
    const [complete] = stub.calls("CompleteMultipartUpload");
    assert.equal(headerOf(complete as never, "if-none-match"), "*");
    for (const request of [...stub.calls("UploadPart"), ...stub.calls("CreateMultipartUpload")]) {
      assert.equal(headerOf(request, "if-none-match"), undefined);
    }
    assert.deepEqual(stub.objects.get(objectKey(hash))?.bytes, Buffer.from(big));
  });

  test(`${profile}: a write to a key the store holds leaves the object untouched`, async () => {
    const { stub, store } = await open(profile);
    const bytes = data(2000, 3);
    const hash = await store.put(bytes);
    const before = stub.objects.get(objectKey(hash));
    assert.equal(await store.put(bytes), hash);
    const puts = stub.calls("PutObject");
    assert.deepEqual(
      puts.map((r) => r.status),
      [200, 412],
    );
    assert.equal(stub.calls("HeadObject").length, 1);
    assert.equal(stub.objects.get(objectKey(hash))?.etag, before?.etag);
    assert.deepEqual(stub.objects.get(objectKey(hash))?.bytes, before?.bytes);

    const planted = data(2000, 4);
    stub.plant(objectKey(hash), planted);
    const etag = stub.objects.get(objectKey(hash))?.etag;
    assert.equal(await store.put(bytes), hash);
    assert.deepEqual(stub.objects.get(objectKey(hash))?.bytes, Buffer.from(planted));
    assert.equal(stub.objects.get(objectKey(hash))?.etag, etag);
  });

  test(`${profile}: a large blob the bucket holds is not sent again`, async () => {
    const { stub, store } = await open(profile);
    const big = data(6 * MIB, 5);
    const hash = await store.put(big);
    const sent = stub.calls("UploadPart").length;
    assert.equal(await store.put(big), hash);
    await store.putStream(hash, stream(big), { size: big.length });
    assert.equal(stub.calls("UploadPart").length, sent);
    const error = await failure(
      store.putStream(hash, stream(data(6 * MIB, 6)), { size: big.length }),
    );
    assert.equal(error.kind, "hash_mismatch");
  });

  test(`${profile}: a 412 on CompleteMultipartUpload is success once HeadObject confirms the size`, async () => {
    const { stub, store } = await open(profile);
    const big = data(6 * MIB, 5);
    const hash = sha(big);
    stub.plant(objectKey(hash), data(6 * MIB, 6));
    const etag = stub.objects.get(objectKey(hash))?.etag;
    // Another writer stores it after this one asked.
    stub.script("HeadObject", { status: 404 });
    await store.putStream(hash, stream(big), { size: big.length });
    assert.deepEqual(
      stub.calls("CompleteMultipartUpload").map((r) => r.status),
      [412],
    );
    assert.equal(stub.calls("HeadObject").length, 2);
    assert.equal(stub.objects.get(objectKey(hash))?.etag, etag);
    assert.equal(stub.uploads.size, 0);
    if (profile === "r2") {
      assert.deepEqual(
        stub.calls("AbortMultipartUpload").map((r) => r.status),
        [404],
      );
    }
  });

  test(`${profile}: a 412 with a different size is a damaged object`, async () => {
    const { stub, store } = await open(profile);
    const bytes = data(500, 7);
    stub.plant(objectKey(sha(bytes)), data(499, 7));
    const error = await failure(store.put(bytes));
    assert.equal(error.kind, "hash_mismatch");
    assert.equal(error.details.size, 500);
    assert.equal(error.details.actualSize, 499);
  });

  test(`${profile}: a 409 on PutObject restarts the write from the beginning`, async () => {
    const { stub, store } = await open(profile);
    const bytes = data(3000, 8);
    stub.script("PutObject", { status: 409, code: "ConditionalRequestConflict" });
    const hash = await store.put(bytes);
    const puts = stub.calls("PutObject");
    assert.equal(puts.length, 2);
    assert.deepEqual(
      puts.map((r) => [r.status, r.bodyLength, r.bodySha256]),
      [
        [409, 3000, sha(bytes)],
        [200, 3000, sha(bytes)],
      ],
    );
    assert.deepEqual(stub.objects.get(objectKey(hash))?.bytes, Buffer.from(bytes));

    const dir = await tempDir("s3-putfile");
    try {
      const file = join(dir, "blob");
      const more = data(4000, 9);
      await writeFile(file, more);
      stub.script("PutObject", { status: 409, code: "ConditionalRequestConflict" });
      const fileHash = await store.putFile(file);
      assert.equal(fileHash, sha(more));
      assert.deepEqual(
        stub
          .calls("PutObject")
          .slice(2)
          .map((r) => [r.status, r.bodyLength, r.bodySha256]),
        [
          [409, 4000, sha(more)],
          [200, 4000, sha(more)],
        ],
      );
    } finally {
      await cleanup(dir);
    }
  });

  test(`${profile}: a 409 on CompleteMultipartUpload restarts the write, also after R2 aborted the upload`, async () => {
    const { stub, store } = await open(profile);
    const big = data(6 * MIB, 10);
    stub.script("CompleteMultipartUpload", { status: 409, code: "ConditionalRequestConflict" });
    const hash = await store.put(big);
    assert.equal(stub.calls("CreateMultipartUpload").length, 2);
    assert.deepEqual(
      stub.calls("CompleteMultipartUpload").map((r) => r.status),
      [409, 200],
    );
    const parts = stub.calls("UploadPart");
    assert.equal(parts.length, 4);
    assert.deepEqual(
      parts.slice(0, 2).map((r) => r.bodySha256),
      parts.slice(2).map((r) => r.bodySha256),
    );
    assert.deepEqual(stub.objects.get(objectKey(hash))?.bytes, Buffer.from(big));
    assert.equal(stub.uploads.size, 0);
    const aborts = stub.calls("AbortMultipartUpload").map((r) => r.status);
    assert.deepEqual(aborts, profile === "r2" ? [404] : [204]);

    const dir = await tempDir("s3-putfile-big");
    try {
      const file = join(dir, "big");
      const other = data(6 * MIB, 11);
      await writeFile(file, other);
      stub.script("CompleteMultipartUpload", { status: 409, code: "ConditionalRequestConflict" });
      assert.equal(await store.putFile(file), sha(other));
      assert.deepEqual(stub.objects.get(objectKey(sha(other)))?.bytes, Buffer.from(other));
    } finally {
      await cleanup(dir);
    }
  });

  test(`${profile}: a repeated 409 is unavailable, and a one-shot putStream is not restarted`, async () => {
    const { stub, store } = await open(profile);
    const bytes = data(3000, 12);
    stub.script("PutObject", { status: 409, code: "ConditionalRequestConflict" });
    stub.script("PutObject", { status: 409, code: "ConditionalRequestConflict" });
    const twice = await failure(store.put(bytes));
    assert.equal(twice.kind, "unavailable");
    assert.equal(stub.calls("PutObject").length, 2);
    assert.equal(stub.objects.size, 0);

    const big = data(6 * MIB, 13);
    stub.script("CompleteMultipartUpload", { status: 409, code: "ConditionalRequestConflict" });
    const once = await failure(store.putStream(sha(big), stream(big), { size: big.length }));
    assert.equal(once.kind, "unavailable");
    assert.equal(stub.calls("CompleteMultipartUpload").length, 1);
    assert.equal(stub.objects.size, 0);
  });
}

test("a write reset before its 412 arrives is success once HeadObject confirms the size", async () => {
  const { stub, store } = await open("aws");
  const bytes = data(MIB, 9);
  const hash = await store.put(bytes);
  const handle = stub.handle.bind(stub);
  // As versitygw does on macOS: the server answers 412 before reading the body, and the client sees the reset.
  stub.handle = async (request, options) => {
    if (request.method === "PUT" && request.headers["if-none-match"] === "*") {
      throw Object.assign(new Error("write ECONNRESET"), { code: "ECONNRESET" });
    }
    return handle(request, options);
  };
  assert.equal(await store.put(bytes), hash);
  assert.equal(stub.calls("HeadObject").length, 1);
  assert.equal((await failure(store.put(data(10, 10)))).kind, "unavailable");
});

test("r2: no request carries a checksum header, and the stub refuses one", async () => {
  const { stub, store } = await open("r2");
  const small = data(1000, 14);
  const big = data(6 * MIB, 15);
  const smallHash = await store.put(small);
  const bigHash = await store.put(big);
  assert.deepEqual(await store.get(smallHash), small);
  assert.deepEqual(await store.get(bigHash), big);
  await store.has(smallHash);
  assert.ok(stub.requests.length > 5);
  for (const request of stub.requests) {
    assert.deepEqual(
      Object.keys(request.headers).filter(
        (n) =>
          n.startsWith("x-amz-checksum-") ||
          n === "x-amz-sdk-checksum-algorithm" ||
          n === "x-amz-trailer" ||
          n === "content-encoding",
      ),
      [],
      request.operation,
    );
    assert.notEqual(request.status, 501);
  }

  const raw = createS3Stub("r2");
  const direct = new S3Client({
    region: "auto",
    endpoint: "https://acct.r2.cloudflarestorage.com",
    credentials: { accessKeyId: KEY_ID, secretAccessKey: SECRET },
    requestHandler: raw as never,
  });
  const error = (await direct
    .send(new PutObjectCommand({ Bucket: "bucket", Key: "k", Body: Buffer.from("hello") }))
    .catch((e: unknown) => e)) as { name?: string; $metadata?: { httpStatusCode?: number } };
  assert.equal(error.$metadata?.httpStatusCode, 501);
  assert.equal(error.name, "NotImplemented");
  assert.equal(raw.objects.size, 0);
});

test("aws: the SDK default checksums stay and no whole-object checksum is sent", async () => {
  const { stub, store } = await open("aws");
  await store.put(data(1000, 16));
  const big = data(6 * MIB, 17);
  await store.put(big);
  const [single] = stub.calls("PutObject");
  assert.ok(single);
  assert.deepEqual(Object.keys(single.checksums), ["crc32"]);
  assert.match(single.checksums.crc32 ?? "", /^[A-Za-z0-9+/]{6}==$/);
  const parts = stub.calls("UploadPart");
  assert.equal(parts.length, 2);
  for (const part of parts) assert.deepEqual(Object.keys(part.checksums), ["crc32"]);
  assert.notEqual(parts[0]?.checksums.crc32, parts[1]?.checksums.crc32);
  const whole = Buffer.alloc(4);
  whole.writeUInt32BE(crc32(big));
  for (const part of parts) assert.notEqual(part.checksums.crc32, whole.toString("base64"));
  const [create] = stub.calls("CreateMultipartUpload");
  assert.deepEqual(
    Object.keys(create?.headers ?? {}).filter((n) => n.startsWith("x-amz-checksum-")),
    ["x-amz-checksum-algorithm"],
  );
  assert.deepEqual(create?.checksums, {});
  assert.deepEqual(stub.calls("CompleteMultipartUpload")[0]?.checksums, {});
});

test("retries are the SDK standard mode: one SlowDown is retried, three are unavailable", async () => {
  const { stub, store } = await open("aws");
  const bytes = data(1500, 18);
  stub.script("PutObject", { status: 503, code: "SlowDown", headers: { "retry-after": "1" } });
  const hash = await store.put(bytes);
  assert.deepEqual(
    stub.calls("PutObject").map((r) => [r.status, r.bodySha256]),
    [
      [503, sha(bytes)],
      [200, sha(bytes)],
    ],
  );
  assert.deepEqual(stub.objects.get(objectKey(hash))?.bytes, Buffer.from(bytes));

  const other = data(1600, 19);
  for (let i = 0; i < 3; i++) {
    stub.script("PutObject", { status: 503, code: "SlowDown", headers: { "retry-after": "1" } });
  }
  const error = await failure(store.put(other));
  assert.equal(error.kind, "unavailable");
  assert.equal(error.details.status, 503);
  assert.equal(error.details.code, "SlowDown");
  assert.equal(stub.calls("PutObject").length, 2 + 3);
});

test("a 503 with Retry-After is retried after the stated wait", async () => {
  const { stub, store } = await open("aws");
  stub.script("PutObject", {
    status: 503,
    code: "ServiceUnavailable",
    headers: { "retry-after": "2" },
  });
  await store.put(data(10, 29));
  const puts = stub.calls("PutObject");
  assert.deepEqual(
    puts.map((r) => r.status),
    [503, 200],
  );
  assert.ok((puts[1]?.at ?? 0) - (puts[0]?.at ?? 0) >= 1900);
});

for (const profile of PROFILES) {
  test(`${profile}: key credentials sign requests, with and without a session token`, async () => {
    const plain = await open(profile);
    const hash = await plain.store.put(data(100, 20));
    await plain.store.get(hash);
    assert.ok(plain.stub.requests.length >= 2);
    for (const request of plain.stub.requests) {
      assert.match(
        request.headers.authorization ?? "",
        new RegExp(`^AWS4-HMAC-SHA256 Credential=${KEY_ID}/\\d{8}/`),
      );
      assert.equal(request.headers["x-amz-security-token"], undefined);
    }

    const withToken = await open(profile, { source: keySource({ sessionToken: TOKEN }) });
    await withToken.store.put(data(100, 21));
    await withToken.store.describe();
    assert.ok(withToken.stub.requests.length >= 2);
    for (const request of withToken.stub.requests) {
      assert.match(request.headers.authorization ?? "", new RegExp(`Credential=${KEY_ID}/`));
      assert.equal(request.headers["x-amz-security-token"], TOKEN, request.operation);
    }
  });
}

test("a definition with no credential or a credential of another kind is refused naming key", async () => {
  const stub = createS3Stub("aws");
  const adapter = createS3Adapter({ requestHandler: stub });
  const none = await failure(
    new StoreRegistry({ builtIns: false }).registerAdapter(adapter).open(STORE),
  );
  assert.equal(none.kind, "unauthenticated");
  assert.match(none.message, /accepted kinds: key/);
  assert.deepEqual(none.details.accepts, ["key", "profile", "identity"]);

  const bearer: CredentialSource = {
    name: "bearer",
    resolve: async () => ({ kind: "bearer", token: "t" }),
  };
  const wrong = await failure(
    new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .registerCredentialSource(bearer)
      .open(STORE),
  );
  assert.equal(wrong.kind, "credential_failed");
  assert.match(wrong.message, /accepted: key/);
  assert.deepEqual(wrong.details.accepts, ["key", "profile", "identity"]);
  assert.equal(stub.requests.length, 0);
});

for (const profile of PROFILES) {
  test(`${profile}: each failure has its own kind naming store, operation and identity`, async () => {
    const { stub, store } = await open(profile);
    const hash = sha(data(10, 22));
    const named = (error: StoreError, operation: string) => {
      assert.equal(error.details.store, STORE);
      assert.equal(error.details.operation, operation);
      assert.equal(error.details.identity, KEY_ID);
    };

    const missing = await failure(store.get(hash));
    assert.equal(missing.kind, "not_found");
    named(missing, "get");

    stub.fail("GetObject", "AccessDenied");
    const forbidden = await failure(store.get(hash));
    assert.equal(forbidden.kind, "forbidden");
    named(forbidden, "get");
    assert.equal(forbidden.details.mayBeAbsent, undefined);

    stub.fail("GetObject", "ExpiredToken");
    const expired = await failure(store.get(hash));
    assert.equal(expired.kind, "expired");
    named(expired, "get");

    stub.fail("ListObjectsV2", "InvalidAccessKeyId");
    const unauthenticated = await failure(
      (async () => {
        for await (const _ of store.list?.() ?? []) void _;
      })(),
    );
    assert.equal(unauthenticated.kind, "unauthenticated");
    named(unauthenticated, "list");

    stub.fail("PutObject", "AccessDenied");
    const put = await failure(store.put(data(10, 23)));
    assert.equal(put.kind, "forbidden");
    named(put, "put");
  });

  test(`${profile}: an answer whose expiresAt has passed is expired, and an open without one is unauthenticated`, async () => {
    const past = await failure(
      open(profile, { source: keySource({ expiresAt: new Date(Date.now() - 1000) }) }),
    );
    assert.equal(past.kind, "expired");
    assert.equal(past.details.store, STORE);
    assert.equal(past.details.operation, "open");
    assert.equal(past.details.identity, KEY_ID);

    const soon = new Date(Date.now() + 300);
    const { store } = await open(profile, { source: keySource({ expiresAt: soon }) });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const lapsed = await failure(store.get(sha(data(10, 24))));
    assert.equal(lapsed.kind, "expired");
    assert.equal(lapsed.details.store, STORE);
    assert.equal(lapsed.details.operation, "get");
    assert.equal(lapsed.details.identity, KEY_ID);

    const none = await failure(open(profile, { source: null }));
    assert.equal(none.kind, "unauthenticated");
    assert.equal(none.details.store, STORE);
    assert.equal(none.details.operation, "open");
    assert.equal(none.details.identity, "anonymous");
  });

  test(`${profile}: the prefix is the decoded path, and an expired message names the store's own words`, async () => {
    const stub = createS3Stub(profile);
    const soon = new Date(Date.now() + 300);
    const registry = new StoreRegistry({ builtIns: false })
      .registerAdapter(createS3Adapter({ requestHandler: stub }))
      .registerCredentialSource(keySource({ expiresAt: soon }));
    const query =
      profile === "aws" ? "" : "?endpoint=https://acct.r2.cloudflarestorage.com&region=auto";
    const store = await registry.open(`s3://credentials-archive/photo archive/été${query}`);
    const bytes = data(10, 25);
    const hash = await store.put(bytes);
    assert.ok(
      [...stub.objects.keys()].includes(`photo archive/été/sha256/${hash}`),
      `stored under ${[...stub.objects.keys()].join(", ")}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const lapsed = await failure(store.get(hash));
    assert.equal(lapsed.kind, "expired");
    assert.equal(lapsed.details.operation, "get");
    assert.ok(lapsed.message.includes("s3://credentials-archive/"), lapsed.message);
    assert.ok(lapsed.message.includes(`(get as ${KEY_ID})`), lapsed.message);
  });

  test(`${profile}: a HeadObject 403 is forbidden with mayBeAbsent`, async () => {
    const { stub, store } = await open(profile);
    stub.fail("HeadObject", "AccessDenied");
    stub.fail("GetObject", "AccessDenied");
    const error = await failure(store.has(sha(data(10, 25))));
    assert.equal(error.kind, "forbidden");
    assert.equal(error.details.mayBeAbsent, true);
    assert.equal(error.details.operation, "has");
    assert.equal(error.details.store, STORE);
    assert.equal(error.details.identity, KEY_ID);
    assert.equal(stub.calls("HeadObject")[0]?.status, 403);
  });
}

test("stat reports a stored blob's size and write time from HeadObject without a GetObject, and entries carry the size", async () => {
  const { stub, store } = await open("aws");
  const bytes = data(37, 41);
  const hash = await store.put(bytes);
  const object = stub.objects.get(objectKey(hash));
  assert.ok(object);
  object.modified = new Date("2026-01-01T00:00:00.000Z");
  const before = stub.calls("GetObject").length;
  assert.deepEqual(await store.stat(hash), { size: 37, modifiedAt: object.modified.getTime() });
  assert.equal(stub.calls("HeadObject").length > 0, true);
  assert.equal(stub.calls("GetObject").length, before);
  const absent = await failure(store.stat(sha(data(5, 42))));
  assert.equal(absent.kind, "not_found");
  assert.equal(absent.details.operation, "stat");
  assert.ok(store.listEntries);
  const entries = [];
  for await (const entry of store.listEntries()) entries.push(entry);
  assert.equal(entries[0]?.size, 37);
});

test("describe reports the caller's ARN on AWS and the key id otherwise", async () => {
  const aws = await open("aws");
  const described = await aws.store.describe();
  assert.equal(described.identity, aws.stub.callerArn);
  assert.equal(described.auth, "key");
  const [sts] = aws.stub.calls("GetCallerIdentity");
  assert.equal(sts?.method, "POST");
  assert.equal(sts?.hostname, "sts.us-east-1.amazonaws.com");
  assert.match(
    sts?.headers.authorization ?? "",
    new RegExp(`Credential=${KEY_ID}/\\d{8}/us-east-1/sts/`),
  );

  aws.stub.fail("GetCallerIdentity", "AccessDenied");
  assert.equal((await aws.store.describe()).identity, KEY_ID);

  const r2 = await open("r2");
  assert.equal((await r2.store.describe()).identity, KEY_ID);
  assert.equal(r2.stub.calls("GetCallerIdentity").length, 0);
});

for (const profile of PROFILES) {
  test(`${profile}: versioning is on for Enabled, off for Suspended, none or NotImplemented, unknown otherwise`, async () => {
    const { stub, store } = await open(profile);
    assert.equal((await store.describe()).versioning, "off");
    stub.versioning = "Enabled";
    assert.equal((await store.describe()).versioning, "on");
    stub.versioning = "Suspended";
    assert.equal((await store.describe()).versioning, "off");
    stub.versioning = undefined;
    stub.script("GetBucketVersioning", { status: 501, code: "NotImplemented" });
    assert.equal((await store.describe()).versioning, "off");
    assert.equal(stub.calls("GetBucketVersioning").length, 4);
    stub.fail("GetBucketVersioning", "AccessDenied");
    assert.equal((await store.describe()).versioning, "unknown");
  });

  test(`${profile}: a credential that lapsed is asked for again and the fresh key signs the next call`, async () => {
    const first = "AKIAFIRSTKEY0000001";
    const second = "AKIASECONDKEY000002";
    let asked = 0;
    const source: CredentialSource = {
      name: "keys",
      resolve: async () =>
        ++asked === 1
          ? { kind: "key", id: first, secret: SECRET, expiresAt: new Date(Date.now() + 300) }
          : { kind: "key", id: second, secret: SECRET },
    };
    const { stub, store } = await open(profile, { source });
    const bytes = data(10, 26);
    const hash = await store.put(bytes);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(await store.get(hash), bytes);
    assert.match(
      stub.calls("PutObject")[0]?.headers.authorization ?? "",
      new RegExp(`Credential=${first}/`),
    );
    assert.match(
      stub.calls("GetObject")[0]?.headers.authorization ?? "",
      new RegExp(`Credential=${second}/`),
    );
  });

  for (const [code, kind] of [
    ["ExpiredToken", "expired"],
    ["InvalidAccessKeyId", "unauthenticated"],
  ] as const) {
    test(`${profile}: a bodyless ${code} on HeadObject is re-asked with a ranged GET and reported ${kind}`, async () => {
      const { stub, store } = await open(profile);
      stub.fail("HeadObject", code);
      stub.fail("GetObject", code);
      const hash = sha(data(10, 25));
      for (const [operation, run] of [
        ["has", () => store.has(hash)],
        ["remove", () => store.remove?.(hash)],
      ] as const) {
        const error = await failure(Promise.resolve(run()));
        assert.equal(error.kind, kind);
        assert.equal(error.details.operation, operation);
      }
      assert.equal(stub.calls("HeadObject")[0]?.status, code === "ExpiredToken" ? 400 : 403);
      assert.equal(stub.calls("GetObject")[0]?.headers.range, "bytes=0-0");
      assert.equal(stub.calls("GetObject").length, 2);
    });
  }

  test(`${profile}: stat falls back to a ranged GET after a HEAD 403 and reads the size from the content range`, async () => {
    const { stub, store } = await open(profile);
    const hash = await store.put(data(10, 43));
    const empty = await store.put(new Uint8Array(0));
    stub.fail("HeadObject", "AccessDenied");
    const stat = await store.stat(hash);
    assert.equal(stat.size, 10);
    assert.equal(typeof stat.modifiedAt, "number");
    assert.equal(stub.calls("GetObject").at(-1)?.headers.range, "bytes=0-0");
    assert.equal((await store.stat(empty)).size, 0);
    assert.equal((await failure(store.stat(sha(data(10, 44))))).kind, "not_found");
  });

  test(`${profile}: stat fails rather than reporting size 0 when a reply carries no size`, async () => {
    const { stub, store } = await open(profile);
    const hash = await store.put(data(10, 45));
    stub.script("HeadObject", { status: 200 });
    const error = await failure(store.stat(hash));
    assert.notEqual(error.kind, "not_found");
    assert.equal(error.details.operation, "stat");
    assert.equal((await store.stat(hash)).size, 10);
  });

  test(`${profile}: a HEAD 403 whose ranged GET succeeds, is empty or finds nothing answers has`, async () => {
    const { stub, store } = await open(profile);
    const bytes = data(10, 27);
    const hash = await store.put(bytes);
    const empty = sha(new Uint8Array(0));
    await store.put(new Uint8Array(0));
    stub.fail("HeadObject", "AccessDenied");
    assert.equal(await store.has(hash), true);
    assert.equal(await store.has(empty), true);
    assert.equal(stub.calls("GetObject").at(-1)?.status, 416);
    assert.equal(await store.has(sha(data(10, 28))), false);
    assert.equal(stub.calls("GetObject").at(-1)?.status, 404);
  });
}

test("the secret appears in no description, error message or error details", async () => {
  const seen: string[] = [];
  for (const profile of PROFILES) {
    const { stub, store } = await open(profile, { source: keySource({ sessionToken: TOKEN }) });
    seen.push(JSON.stringify(await store.describe()));
    stub.fail("GetObject", "AccessDenied");
    const hash = sha(data(10, 26));
    for (const error of [
      await failure(store.get(hash)),
      await failure(
        store
          .has(sha(data(10, 27)))
          .then(() => store.put(data(10, 27)))
          .then(() => store.get(hash)),
      ),
    ]) {
      seen.push(error.message, JSON.stringify(error.details));
    }
    for (const request of stub.requests) seen.push(JSON.stringify(request));
  }
  assert.ok(seen.length > 6);
  for (const text of seen) assert.equal(text.includes(SECRET), false);
});

test("a getStream of more than 1 MiB arrives in several chunks and putFile and getFile round-trip", async () => {
  const { stub, store } = await open("aws");
  const big = data(3 * MIB + 17, 28);
  const hash = await store.put(big);
  assert.equal(stub.calls("UploadPart").length, 0);
  const reader = (await store.getStream(hash)).getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  assert.ok(chunks.length > 1);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(big));

  const dir = await tempDir("s3-getfile");
  try {
    const path = join(dir, "out");
    await store.getFile(hash, path);
    assert.deepEqual(new Uint8Array(await readFile(path)), big);
  } finally {
    await cleanup(dir);
  }
});

for (const profile of PROFILES) {
  const linkOf = async (store: BlobStore, hash: string, expiresInS: number) => {
    assert.ok(store.share);
    const link = await store.share(hash, { expiresInS });
    return { link, url: new URL(link.url) };
  };

  test(`${profile}: share signs a GET link for the blob's key with the expiry asked`, async () => {
    const { stub, store } = await open(profile);
    const bytes = data(300, 40);
    const hash = await store.put(bytes);
    const before = Date.now();
    const { link, url } = await linkOf(store, hash, 900);
    const key = objectKey(hash);
    if (profile === "aws") {
      assert.equal(url.hostname.split(".")[0], "bucket");
      assert.equal(url.pathname, `/${key}`);
    } else {
      assert.ok(
        url.hostname === "bucket.acct.r2.cloudflarestorage.com" ||
          url.pathname === `/bucket/${key}`,
      );
      assert.ok(url.pathname.endsWith(`/${key}`));
    }
    assert.equal(url.searchParams.get("X-Amz-Expires"), "900");
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.equal(link.expiresInS, 900);
    assert.equal("limitedBy" in link, false);
    assert.ok(Math.abs(link.expiresAt.getTime() - (before + 900_000)) < 5000);
    const answer = await stub.fetch(link.url);
    assert.equal(answer.status, 200);
    assert.deepEqual(new Uint8Array(await answer.arrayBuffer()), bytes);
  });

  test(`${profile}: describe reports share as supported with SigV4's seven days`, async () => {
    const { store } = await open(profile);
    const { share } = (await store.describe()).operations;
    assert.notEqual(share.state, "unsupported");
    assert.equal(share.maxExpiresInS, 604800);
  });

  test(`${profile}: a link longer than seven days is refused before any request`, async () => {
    const { stub, store } = await open(profile);
    const hash = await store.put(data(10, 41));
    const count = stub.requests.length;
    assert.ok(store.share);
    const error = await failure(store.share(hash, { expiresInS: 604801 }));
    assert.equal(error.kind, "invalid_input");
    assert.equal(stub.requests.length, count);
  });

  test(`${profile}: a credential that ends sooner than the link limits it and the result says so`, async () => {
    const expiresAt = new Date(Date.now() + 120_000);
    const { store } = await open(profile, { source: keySource({ expiresAt }) });
    const hash = await store.put(data(10, 42));
    const { link, url } = await linkOf(store, hash, 3600);
    assert.equal(link.limitedBy, "credential");
    assert.ok(link.expiresInS <= 120 && link.expiresInS >= 118, String(link.expiresInS));
    assert.equal(url.searchParams.get("X-Amz-Expires"), String(link.expiresInS));
    assert.ok(link.expiresAt.getTime() <= expiresAt.getTime());
  });

  test(`${profile}: share of a hash the store does not hold is not_found`, async () => {
    const { store } = await open(profile);
    assert.ok(store.share);
    const error = await failure(store.share("0".repeat(64), { expiresInS: 60 }));
    assert.equal(error.kind, "not_found");
  });

  test(`${profile}: a link is refused once its time has passed`, async () => {
    const { stub, store } = await open(profile);
    const hash = await store.put(data(10, 43));
    // SigV4 dates have whole-second precision. Straddle expiry by one millisecond.
    const realNow = Date.now;
    let now = Math.floor(realNow() / 1000) * 1000;
    Date.now = () => now;
    try {
      const { link } = await linkOf(store, hash, 1);
      now += 999;
      assert.equal((await stub.fetch(link.url)).status, 200);
      now += 2;
      const late = await stub.fetch(link.url);
      assert.equal(late.status, 403);
      assert.match(await late.text(), /Request has expired/);
    } finally {
      Date.now = realNow;
    }
  });
}

// Bun has no module resolve hooks, so it cannot hide a peer that is installed.
const { createRequire, registerHooks } = nodeModule as Partial<typeof nodeModule> &
  Pick<typeof nodeModule, "createRequire">;

test("S3 requests the optional peer only for its selected AWS credential source", {
  skip: registerHooks ? false : "this runtime has no module.registerHooks",
}, async () => {
  if (!registerHooks) return;
  for (const [answer, name, version] of [
    [{ kind: "profile", profile: "media" }, "@aws-sdk/credential-provider-ini", "^3.974.2"],
    [{ kind: "identity" }, "@aws-sdk/credential-provider-node", "^3.973.2"],
  ] as const) {
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === name && context.parentURL?.endsWith("/blob-store-s3.ts")) {
          throw Object.assign(new Error("absent"), { code: "ERR_MODULE_NOT_FOUND" });
        }
        return next(specifier, context);
      },
    });
    try {
      await open("aws");
      const error = await failure(
        open("aws", { source: { name: "aws", resolve: async () => answer } }),
      );
      assert.equal(error.kind, "unsupported");
      const install = `npm install ${name}@${version}`;
      assert.deepEqual(error.details, { packages: [{ name, version }], install });
      assert.ok(error.message.includes(install));
    } finally {
      hooks.deregister();
    }
  }
});

test("S3 uses only the named profile and explains how to restore a lost profile", async (t) => {
  const dir = await tempDir("s3-profile");
  const env = process.env;
  const file = join(dir, "credentials");
  process.env = {
    ...env,
    AWS_SHARED_CREDENTIALS_FILE: file,
    AWS_CONFIG_FILE: join(dir, "config"),
    AWS_ACCESS_KEY_ID: "ambient",
    AWS_SECRET_ACCESS_KEY: SECRET,
    AWS_EC2_METADATA_DISABLED: "true",
  };
  t.after(async () => {
    process.env = env;
    await cleanup(dir);
  });
  await writeFile(
    file,
    `[media]\naws_access_key_id=${KEY_ID}\naws_secret_access_key=${SECRET}\naws_session_token=${TOKEN}\n`,
  );
  const { stub, store } = await open("r2", {
    source: { name: "aws", resolve: async () => ({ kind: "profile", profile: "media" }) },
  });
  const description = await store.describe();
  assert.equal(description.auth, "profile");
  assert.equal(description.identity, "media");
  assert.ok(!JSON.stringify(description).includes(TOKEN));
  await store.put(data(4, 1));
  assert.ok(stub.calls("PutObject")[0]?.headers.authorization?.includes(`Credential=${KEY_ID}/`));
  await writeFile(file, "");
  stub.fail("PutObject", "ExpiredToken");
  const error = await failure(store.put(data(5, 2)));
  assert.equal(error.kind, "expired");
  assert.match(error.message, /Sign in again to AWS profile "media"/);
  assert.equal(stub.calls("PutObject").length, 2);
});

test("S3 says so when no AWS credential or no such profile is found", async (t) => {
  const dir = await tempDir("s3-none");
  const env = process.env;
  process.env = {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("AWS_"))),
    AWS_SHARED_CREDENTIALS_FILE: join(dir, "credentials"),
    AWS_CONFIG_FILE: join(dir, "config"),
    AWS_EC2_METADATA_DISABLED: "true",
  };
  t.after(async () => {
    process.env = env;
    await cleanup(dir);
  });
  for (const [answer, message] of [
    [{ kind: "identity" }, /^No AWS credential was found/],
    [{ kind: "profile", profile: "absent" }, /^The AWS profile "absent" does not exist/],
  ] as const) {
    const error = await failure(
      open("r2", { source: { name: "aws", resolve: async () => answer } }),
    );
    assert.equal(error.kind, "unauthenticated");
    assert.match(error.message, message);
    assert.equal(error.details.operation, "open");
  }
});

test("S3 renews a rejected AWS login session before its local refresh window", async (t) => {
  const dir = await tempDir("s3-login");
  const env = process.env;
  process.env = {
    ...env,
    AWS_SHARED_CREDENTIALS_FILE: join(dir, "credentials"),
    AWS_CONFIG_FILE: join(dir, "config"),
    AWS_LOGIN_CACHE_DIRECTORY: dir,
  };
  t.after(async () => {
    process.env = env;
    await cleanup(dir);
  });
  const session = "arn:aws:iam::123456789012:user/test";
  await writeFile(
    join(dir, "config"),
    `[profile media]\nlogin_session=${session}\nregion=us-east-1\n`,
  );
  const accessToken = {
    accessKeyId: KEY_ID,
    secretAccessKey: SECRET,
    sessionToken: TOKEN,
    expiresAt: new Date(Date.now() + 3600000),
    accountId: "123456789012",
  };
  await writeFile(
    join(dir, `${sha(Buffer.from(session))}.json`),
    JSON.stringify({
      accessToken,
      clientId: "test",
      refreshToken: "test",
      dpopKey: "test",
    }),
  );

  // Leave the SDK's login cache and refresh decision intact. Stub only the sign-in exchange.
  const ini = createRequire(import.meta.resolve("@aws-sdk/credential-provider-ini"));
  const login = createRequire(ini.resolve("@aws-sdk/credential-provider-login"));
  const { SigninClient } = login("@aws-sdk/nested-clients/signin");
  t.mock.method(SigninClient.prototype, "send", async () => ({
    tokenOutput: {
      accessToken: { ...accessToken, accessKeyId: "renewed", sessionToken: "replacement" },
      refreshToken: "renewed",
    },
  }));
  const { stub, store } = await open("r2", {
    source: { name: "aws", resolve: async () => ({ kind: "profile", profile: "media" }) },
  });
  stub.script("PutObject", { status: 400, code: "ExpiredToken" });
  const bytes = data(23, 7);
  assert.equal(await store.put(bytes), sha(bytes));
  assert.deepEqual(
    stub.calls("PutObject").map((call) => call.headers["x-amz-security-token"]),
    [TOKEN, "replacement"],
  );
  assert.deepEqual(await store.get(sha(bytes)), bytes);
});

async function platformStore(t: TestContext) {
  const env = process.env;
  const expiry = new Date(Date.now() + 3600000);
  const renewed = new Date(expiry.getTime() + 3600000);
  process.env = {
    ...env,
    AWS_ACCESS_KEY_ID: KEY_ID,
    AWS_SECRET_ACCESS_KEY: SECRET,
    AWS_SESSION_TOKEN: TOKEN,
    AWS_CREDENTIAL_EXPIRATION: expiry.toISOString(),
  };
  delete process.env.AWS_PROFILE;
  t.after(() => {
    process.env = env;
  });
  const { stub, store } = await open("aws", {
    source: { name: "platform", resolve: async () => ({ kind: "identity" }) },
  });
  return { stub, store, expiry, renewed };
}

for (const step of ["UploadPart", "CompleteMultipartUpload"]) {
  for (const refusals of [1, 2]) {
    test(`S3 resumable platform renewal at ${step} with ${refusals} refused`, async (t) => {
      const { stub, store } = await platformStore(t);
      const dir = await tempDir("s3-renew");
      t.after(() => cleanup(dir));
      const path = join(dir, "file.bin");
      const bytes = data(500, 7);
      await writeFile(path, bytes);
      for (let i = 0; i < refusals; i++) stub.script(step, { status: 400, code: "ExpiredToken" });
      const handle = stub.handle.bind(stub);
      stub.handle = async (request, options) => {
        const reply = await handle(request, options);
        if (stub.calls(step).length === 1) process.env.AWS_SESSION_TOKEN = "replacement";
        return reply;
      };
      const upload = store.putFile(path, { onResumeToken: () => {} });
      if (refusals === 2) {
        await assert.rejects(upload, { kind: "expired" });
      } else {
        assert.equal(await upload, sha(bytes));
        assert.deepEqual(await store.get(sha(bytes)), bytes);
      }
      assert.deepEqual(
        stub.calls(step).map((call) => call.headers["x-amz-security-token"]),
        [TOKEN, "replacement"],
      );
      assert.equal(stub.calls("CreateMultipartUpload").length, 1);
      if (step === "CompleteMultipartUpload") assert.equal(stub.calls("UploadPart").length, 1);
    });
  }
}

test("S3 renews the SDK identity during multipart put and bounds expiry retries", async (t) => {
  const { stub, store, expiry, renewed } = await platformStore(t);
  const description = await store.describe();
  assert.equal(description.auth, "identity");
  assert.equal(description.identity, stub.callerArn);
  assert.deepEqual(description.expiresAt, expiry);
  assert.ok(!JSON.stringify(description).includes(TOKEN));
  assert.ok(!JSON.stringify(description).includes(SECRET));
  const handle = stub.handle.bind(stub);
  stub.script("CompleteMultipartUpload", { status: 400, code: "ExpiredToken" });
  stub.handle = async (request, options) => {
    const reply = await handle(request, options);
    if (stub.calls("CompleteMultipartUpload").length === 1) {
      process.env.AWS_SESSION_TOKEN = "replacement";
      process.env.AWS_CREDENTIAL_EXPIRATION = renewed.toISOString();
    }
    return reply;
  };
  const bytes = data(6 * MIB, 43);
  assert.equal(await store.put(bytes), sha(bytes));
  assert.deepEqual(
    stub.calls("CompleteMultipartUpload").map((call) => call.headers["x-amz-security-token"]),
    [TOKEN, "replacement"],
  );
  assert.deepEqual(await store.get(sha(bytes)), bytes);
  assert.deepEqual((await store.describe()).expiresAt, renewed);
  stub.fail("PutObject", "ExpiredToken");
  const error = await failure(store.put(data(7, 29)));
  assert.equal(error.kind, "expired");
  assert.match(error.message, /Restore the AWS platform identity/);
  assert.equal(stub.calls("PutObject").length, 2);
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await pause(25);
  assert.ok(check(), "the condition never held");
}

for (const profile of PROFILES) {
  test(`${profile}: aborting a multipart putStream leaves no object and no open upload`, async () => {
    const { store, stub } = await open(profile);
    const big = data(12 * MIB, 41);
    const hash = sha(big);
    const reason = new Error("stop the upload");
    const controller = new AbortController();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 11; i++) c.enqueue(big.subarray(i * MIB, (i + 1) * MIB));
      },
      pull: () => new Promise(() => {}),
    });
    const pending = store.putStream(hash, source, { size: big.length, signal: controller.signal });
    const settled = pending.then(
      () => undefined,
      (error) => error,
    );
    await until(() => stub.calls("UploadPart").length > 0);
    controller.abort(reason);
    assert.equal(await settled, reason);
    assert.equal(stub.objects.has(objectKey(hash)), false);
    assert.equal(stub.uploads.size, 0);
    assert.equal(stub.calls("AbortMultipartUpload").length, 1);
  });

  test(`${profile}: aborting a put before it starts sends nothing`, async () => {
    const { store, stub } = await open(profile);
    const reason = new Error("never mind");
    const controller = new AbortController();
    controller.abort(reason);
    await assert.rejects(
      store.put(data(64, 3), { signal: controller.signal }),
      (e) => e === reason,
    );
    assert.equal(stub.objects.size, 0);
  });

  test(`${profile}: aborting a getStream mid-body rejects the read with the reason`, async () => {
    const { store, stub } = await open(profile);
    const big = data(6 * MIB, 42);
    const hash = sha(big);
    stub.plant(objectKey(hash), big);
    const reason = new Error("stop the read");
    const controller = new AbortController();
    const body = await store.getStream(hash, { signal: controller.signal });
    const reader = body.getReader();
    assert.ok((await reader.read()).value);
    controller.abort(reason);
    await assert.rejects(
      (async () => {
        for (;;) if ((await reader.read()).done) return;
      })(),
      (e) => e === reason,
    );
  });

  test(`${profile}: aborting a list ends the iteration with the reason`, async () => {
    const { store, stub } = await open(profile);
    stub.pageSize = 1;
    for (let i = 0; i < 3; i++) {
      const bytes = data(16, 50 + i);
      stub.plant(objectKey(sha(bytes)), bytes);
    }
    assert.ok(store.list);
    const reason = new Error("stop listing");
    const controller = new AbortController();
    let seen = 0;
    await assert.rejects(
      (async () => {
        for await (const _ of store.list?.({ signal: controller.signal }) ?? []) {
          seen++;
          controller.abort(reason);
        }
      })(),
      (e) => e === reason,
    );
    assert.equal(seen, 1);
  });
}

async function localServer(
  t: { after(fn: () => void): void },
  handler: Parameters<typeof createServer>[1],
  idleTimeoutMs = 500,
) {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as { port: number };
  const registry = new StoreRegistry({ builtIns: false, idleTimeoutMs })
    .registerAdapter(createS3Adapter())
    .registerCredentialSource(keySource());
  return registry.open(`s3://bucket?endpoint=http://127.0.0.1:${port}&forcePathStyle=true`);
}

test("a server that never answers fails has and get as unavailable at the idle timeout", async (t) => {
  const store = await localServer(t, () => {});
  const hash = sha(data(8, 1));
  for (const run of [() => store.has(hash), () => store.get(hash)]) {
    const started = Date.now();
    const error = await failure(run());
    assert.equal(error.kind, "unavailable");
    assert.equal(error.details.timeoutMs, 500);
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  }
});

test("a body that keeps arriving is not cut off by the idle timeout", async (t) => {
  const bytes = data(1400, 7);
  const store = await localServer(t, (_req, res) => {
    res.writeHead(200, { "content-length": String(bytes.length) });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(bytes.subarray(sent, sent + 100));
      sent += 100;
      if (sent >= bytes.length) {
        clearInterval(timer);
        res.end();
      }
    }, 150);
    res.on("close", () => clearInterval(timer));
  });
  const got = await store.get(sha(bytes));
  assert.equal(sha(got), sha(bytes));
});

test("a reader that pauses longer than the idle timeout is not cut off, a stalled body still is", async (t) => {
  const big = data(24 * MIB, 9);
  let requests = 0;
  const store = await localServer(
    t,
    (_req, res) => {
      res.writeHead(200, { "content-length": String(big.length) });
      if (++requests === 2) {
        res.write(big.subarray(0, MIB));
        return;
      }
      res.end(big);
    },
    400,
  );
  const reader = (await store.getStream(sha(big))).getReader();
  const parts = [(await reader.read()).value as Uint8Array];
  await pause(1200);
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  assert.equal(sha(Buffer.concat(parts)), sha(big));

  const stalled = (await store.getStream(sha(big))).getReader();
  const error = await failure(
    (async () => {
      for (;;) await stalled.read();
    })(),
  );
  assert.equal(error.kind, "unavailable");
  assert.equal(error.details.timeoutMs, 400);
});

test("an abort that lands after the server committed the object resolves with the hash", async (t) => {
  const bytes = data(4096, 11);
  const controller = new AbortController();
  let stored = false;
  const store = await localServer(t, (req, res) => {
    if (req.method === "PUT") {
      req.resume();
      req.on("end", () => {
        stored = true;
        controller.abort(new Error("late abort"));
        setTimeout(() => res.writeHead(200, { etag: '"1"' }).end(), 100);
      });
      return;
    }
    if (stored) res.writeHead(200, { "content-length": String(bytes.length), etag: '"1"' });
    else res.writeHead(404);
    res.end();
  });
  assert.equal(await store.put(bytes, { signal: controller.signal }), sha(bytes));
});

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

for (const profile of PROFILES) {
  test(`${profile}: getRangeUnverified asks the server for only the named range`, async () => {
    const { store, stub } = await open(profile);
    assert.ok(store.getRangeUnverified);
    const bytes = data(MIB, 3);
    const hash = await store.put(bytes);
    const read = (range: { offset: number; length?: number }) =>
      store.getRangeUnverified!(hash, range).then(bytesOf);
    assert.deepEqual(await read({ offset: 1000, length: 500 }), bytes.subarray(1000, 1500));
    const [middle] = stub.calls("GetObject");
    assert.equal(middle?.headers.range, "bytes=1000-1499");
    assert.equal(middle?.status, 206);
    assert.deepEqual(await read({ offset: MIB - 100 }), bytes.subarray(MIB - 100));
    assert.equal(stub.calls("GetObject")[1]?.headers.range, `bytes=${MIB - 100}-`);
    assert.deepEqual(await read({ offset: MIB - 10, length: 500 }), bytes.subarray(MIB - 10));
    assert.deepEqual(await read({ offset: MIB }), new Uint8Array());
    assert.deepEqual(await read({ offset: MIB + 5, length: 3 }), new Uint8Array());
  });

  test(`${profile}: getRangeUnverified reads an empty blob as empty and an absent blob as not_found`, async () => {
    const { store } = await open(profile);
    assert.ok(store.getRangeUnverified);
    const hash = await store.put(new Uint8Array());
    assert.deepEqual(
      await bytesOf(await store.getRangeUnverified(hash, { offset: 0 })),
      new Uint8Array(),
    );
    assert.deepEqual(
      await bytesOf(await store.getRangeUnverified(hash, { offset: 4, length: 2 })),
      new Uint8Array(),
    );
    const absent = sha(data(8, 9));
    assert.equal(
      (await failure(store.getRangeUnverified(absent, { offset: 0 }))).kind,
      "not_found",
    );
  });
}
