import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type BlobStore,
  type CredentialAnswer,
  type OpenBlobStoreOptions,
  openBlobStore,
  type StoreCallEvent,
  StoreRegistry,
} from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { sha256Hex } from "../src/sha256.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const MARKER = "BLOB-CONTENT-MARKER-7f3a9c-do-not-leak-0123456789";
const bytes = new TextEncoder().encode(MARKER);
const hash = sha256Hex(bytes);
const ABSENT = "0".repeat(64);
const KEYS = new Set([
  "phase",
  "id",
  "operation",
  "scheme",
  "hash",
  "bytes",
  "durationMs",
  "outcome",
  "errorKind",
]);

const source = (answer: CredentialAnswer) => ({
  name: "secrets",
  async resolve() {
    return answer;
  },
});

async function drain(stream: ReadableStream<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function recorder() {
  const events: StoreCallEvent[] = [];
  return { events, observer: (event: StoreCallEvent) => void events.push(event) };
}

/** Runs every call the store offers and returns the signed URLs it handed out. */
async function exercise(store: BlobStore, { writable = true } = {}) {
  const urls: string[] = [];
  const dir = await tempDir("observe-builtins");
  dirs.push(dir);
  await store.describe();
  if (writable) {
    assert.equal(await store.put(bytes), hash);
    assert.equal(await store.put(new Blob([bytes])), hash);
    assert.equal(
      await store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
      hash,
    );
    const input = join(dir, "input");
    await writeFile(input, bytes);
    assert.equal(await store.putFile(input), hash);
  }
  assert.equal(await store.has(hash), true);
  assert.equal(await store.has(ABSENT), false);
  await store.stat(hash);
  assert.deepEqual(Buffer.from(await store.get(hash)), Buffer.from(bytes));
  assert.deepEqual(await drain(await store.getStream(hash)), Buffer.from(bytes));
  if (store.getRangeUnverified) {
    await drain(await store.getRangeUnverified(hash, { offset: 5, length: 10 }));
  }
  await store.getFile(hash, join(dir, "output"));
  assert.equal(await store.blob(hash).text(), MARKER);
  if (store.list) for await (const _ of store.list()) void _;
  if (store.listEntries) for await (const _ of store.listEntries()) void _;
  if (store.share) urls.push((await store.share(hash, { expiresInS: 60 })).url);
  if (store.uploadLink) {
    const other = new TextEncoder().encode("another body of bytes");
    const link = await store.uploadLink(sha256Hex(other), { size: other.length, expiresInS: 60 });
    urls.push(link.url);
  }
  await assert.rejects(store.get(ABSENT));
  if (store.remove) await store.remove(hash);
  return urls;
}

function prove(
  events: StoreCallEvent[],
  { secrets, urls, store }: { secrets: string[]; urls: string[]; store: string },
) {
  assert.ok(events.length > 0);
  const starts = events.filter((e) => e.phase === "start");
  const ends = events.filter((e) => e.phase === "end");
  assert.ok(starts.length > 0);
  assert.equal(starts.length, ends.length);
  for (const event of events) {
    for (const [key, value] of Object.entries(event)) {
      assert.ok(KEYS.has(key), `unexpected key ${key}`);
      assert.ok(typeof value === "string" || typeof value === "number", `${key} is not a scalar`);
    }
  }
  assert.ok(ends.some((e) => e.outcome === "failed"));
  const text = JSON.stringify(events);
  const forbidden = [
    ...secrets,
    "://",
    store,
    ...urls,
    ...urls.flatMap((url) => {
      const query = new URL(url).searchParams;
      return ["X-Amz-Signature", "sig", "Signature"]
        .map((name) => query.get(name))
        .filter((value): value is string => Boolean(value));
    }),
    MARKER,
    Buffer.from(MARKER).toString("base64"),
    Buffer.from(MARKER).toString("base64url"),
    Buffer.from(MARKER).toString("hex"),
  ];
  for (const needle of forbidden) {
    assert.ok(needle.length > 0);
    assert.equal(text.includes(needle), false, `the events carry ${needle.slice(0, 24)}`);
  }
}

test("memory: the observer sees no blob bytes", async () => {
  const { events, observer } = recorder();
  const store = await openBlobStore("memory:", { observer });
  const urls = await exercise(store);
  prove(events, { secrets: [], urls, store: "memory:" });
});

test("file: the observer sees no path and no blob bytes", async () => {
  const dir = await tempDir("observe-file");
  dirs.push(dir);
  const { events, observer } = recorder();
  const uri = pathToFileURL(dir).href;
  const store = await openBlobStore(uri, { observer });
  const urls = await exercise(store);
  prove(events, { secrets: [dir], urls, store: dir });
});

test("https: the observer sees no host and no blob bytes", async () => {
  const stored = new Map<string, Uint8Array>([[`/secret-base/sha256/${hash}`, bytes]]);
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = stored.get(new URL(String(input)).pathname);
    if (!body) return new Response(null, { status: 404 });
    return new Response(init?.method === "HEAD" ? null : body, {
      status: 200,
      headers: { "content-length": String(body.length) },
    });
  }) as typeof fetch;
  const { events, observer } = recorder();
  const store = await new StoreRegistry({ builtIns: false, fetch: fetchStub, observer })
    .registerAdapter(httpsAdapter)
    .open("https://hostname-secret.example.test/secret-base/");
  const urls = await exercise(store, { writable: false });
  prove(events, { secrets: ["hostname-secret", "secret-base"], urls, store: "example.test" });
});

for (const profile of ["aws", "r2"] as const) {
  test(`s3 (${profile}): the observer sees no key, signed URL or blob bytes`, async () => {
    const keyId = "AKIADISTINCTIVEKEY0123";
    const secret = "distinctive/Secret+Key/9876543210";
    const sessionToken = "distinctive-session-token-abcdef";
    const stub = createS3Stub(profile, { keys: { [keyId]: secret } });
    const { events, observer } = recorder();
    const query =
      profile === "aws" ? "" : "?endpoint=https://acct.r2.cloudflarestorage.com&region=auto";
    const store = await new StoreRegistry({ builtIns: false, observer })
      .registerAdapter(createS3Adapter({ requestHandler: stub }))
      .registerCredentialSource(source({ kind: "key", id: keyId, secret, sessionToken }))
      .open(`s3://bucket-distinctive/pre/fix${query}`);
    const urls = await exercise(store);
    prove(events, {
      secrets: [keyId, secret, sessionToken, "bucket-distinctive", "cloudflarestorage"],
      urls,
      store: "bucket-distinctive",
    });
  });
}

test("az: the observer sees no account key, signed URL or blob bytes", async (t: TestContext) => {
  const accountKey = Buffer.alloc(32, 42).toString("base64");
  const stub = await azStub(t, { accountKey });
  const { events, observer } = recorder();
  const store = await openBlobStore("az://accountdistinctive/container/pre", {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: [
      source({ kind: "accountKey", accountKey, identity: "identity-distinctive" }),
    ],
    observer,
  } satisfies OpenBlobStoreOptions);
  const urls = await exercise(store);
  prove(events, {
    secrets: [accountKey, "identity-distinctive", "accountdistinctive"],
    urls,
    store: "accountdistinctive",
  });
});

test("gs: the observer sees no private key, signed URL or blob bytes", async (t: TestContext) => {
  const serviceAccount = {
    kind: "serviceAccount" as const,
    projectId: "project-distinctive",
    clientEmail: "sa-distinctive@example.invalid",
    privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString(),
  };
  const stub = await gsStub(t);
  stub.knobs.publicKeys.set(
    serviceAccount.clientEmail,
    createPublicKey(serviceAccount.privateKey).export({ format: "pem", type: "spki" }).toString(),
  );
  const { events, observer } = recorder();
  const store = await openBlobStore("gs://my-bucket/pre", {
    adapters: [stub.adapter],
    credentialSources: [source(serviceAccount)],
    observer,
  });
  const urls = await exercise(store);
  const body = serviceAccount.privateKey.replace(/-----[A-Z ]+-----|\s/g, "");
  prove(events, {
    secrets: [body.slice(0, 40), serviceAccount.clientEmail, serviceAccount.projectId, "my-bucket"],
    urls,
    store: "my-bucket",
  });
});
