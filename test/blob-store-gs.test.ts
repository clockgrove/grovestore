import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  type BlobStore,
  type CredentialAnswer,
  openBlobStore,
  StoreError,
} from "../src/blob-store.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { createGsAdapter, gsAdapter } from "../src/blob-store-gs.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { CEILING, measureRoundTrip, SIZES } from "./helpers/memory.ts";

const uri = "gs://my-bucket/pre";
const serviceAccount = {
  kind: "serviceAccount" as const,
  projectId: "gs-tests",
  clientEmail: "test@example.invalid",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const publicKey = createPublicKey(serviceAccount.privateKey)
  .export({ format: "pem", type: "spki" })
  .toString();
const source = (answer: CredentialAnswer) => ({
  name: "gs",
  async resolve() {
    return answer;
  },
});
const credentialSources = [source(serviceAccount)];

test("gs passes the store suite through the SDK and a stubbed transport", async (t) => {
  const { adapter, place, stats, knobs } = await gsStub(t);
  knobs.publicKeys.set(serviceAccount.clientEmail, publicKey);
  const report = await runStoreSuite({ adapter, uri, place, credentialSources });
  assert.deepEqual(
    report.checks.filter((check) => check.status === "failed"),
    [],
  );
  assert.equal(report.passed, true);
  assert.deepEqual(report.skipped, ["put unsupported", "upload link"]);
  assert.ok(stats.signed > 0);
});

test("gs only creates absent objects", async (t) => {
  const { adapter, place, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = Buffer.from("expected");
  const hash = sha256Hex(bytes);
  await place(hash, Buffer.from("already held"));
  assert.equal(await store.put(bytes), hash);
  assert.equal(stats.writes, 0);
  await assert.rejects(store.get(hash), { kind: "hash_mismatch" });
});

test("gs preserves encoded slashes at prefix boundaries", async (t) => {
  const { adapter, stats } = await gsStub(t, "/pre/");
  const store = await openBlobStore("gs://my-bucket///%2Fpre%2F///", {
    adapters: [adapter],
    credentialSources,
  });
  const bytes = Buffer.from("prefix");
  assert.equal(await store.put(bytes), sha256Hex(bytes));
  assert.equal(stats.writes, 1);
});

test("gs propagates organization policy failures on upload", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  stats.status = 412;
  stats.reason = "orgPolicyConstraintFailed";
  await assert.rejects(store.put(Buffer.from("blocked")), {
    kind: "unavailable",
    details: { store: uri, operation: "put", identity: serviceAccount.clientEmail, status: 412 },
  });
  assert.equal(stats.writes, 0);
});

test("gs refuses missing or unsupported auth and reports the credential identity", async () => {
  await assert.rejects(openBlobStore(uri, { adapters: [gsAdapter] }), {
    kind: "unauthenticated",
    details: {
      store: uri,
      operation: "open",
      identity: "anonymous",
      accepts: ["serviceAccount", "identity"],
    },
  });
  await assert.rejects(
    openBlobStore(uri, {
      adapters: [gsAdapter],
      credentialSources: [source({ kind: "bearer", token: "unused" })],
    }),
    { kind: "credential_failed", message: /accepted: serviceAccount/ },
  );
  await assert.rejects(
    openBlobStore(uri, {
      adapters: [gsAdapter],
      credentialSources: [source({ ...serviceAccount, expiresAt: new Date(0) })],
    }),
    {
      kind: "expired",
      details: { store: uri, operation: "open", identity: serviceAccount.clientEmail },
    },
  );
});

test("gs distinguishes missing, forbidden and lapsed credentials", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  assert.equal((await store.describe()).auth, "serviceAccount");
  for (const [status, kind, reason = ""] of [
    [404, "not_found"],
    [403, "forbidden"],
    [401, "expired"],
    [401, "expired", "authError"],
    [401, "unauthenticated", "required"],
  ] as const) {
    stats.status = status;
    stats.reason = reason;
    await assert.rejects(store.get("0".repeat(64)), (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, kind);
      assert.deepEqual(error.details, {
        store: uri,
        operation: "get",
        identity: serviceAccount.clientEmail,
        status,
      });
      return true;
    });
  }
});

test("gs streams a 32 MiB object in both directions with at most 8 MiB in flight", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const size = 32 * 1024 * 1024;
  const ceiling = 8 * 1024 * 1024;
  const chunk = Buffer.alloc(64 * 1024, 1);
  const digest = createHash("sha256");
  for (let i = 0; i < size; i += chunk.length) digest.update(chunk);
  const hash = digest.digest("hex");
  let produced = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (produced === size) return controller.close();
      produced += chunk.length;
      assert.ok(produced - stats.received <= ceiling);
      controller.enqueue(Buffer.from(chunk));
    },
  });
  await store.putStream(hash, stream, { size });
  assert.equal(stats.received, size);
  const reader = (await store.getStream(hash)).getReader();
  let consumed = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    assert.ok(stats.sent - consumed <= ceiling);
    consumed += value.length;
  }
  assert.equal(consumed, size);
});

test("gs transfers a blob larger than the memory ceiling in both directions", async (t) => {
  const { adapter } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const dir = await tempDir("gs-memory");
  t.after(() => cleanup(dir));
  assert.ok(SIZES[0] > CEILING);
  const { peak } = await measureRoundTrip(store, SIZES[0], dir);
  assert.ok(peak < CEILING, `memory peaked at ${peak} bytes, ceiling ${CEILING}`);
});

function onlyBundledStorage(t: TestContext) {
  const name = "google-auth-library";
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      // A bundle can import Storage without a package on disk for require.resolve.
      if (specifier === "@google-cloud/storage" && context.conditions.includes("require")) {
        throw Object.assign(new Error("No installed storage package"), {
          code: "MODULE_NOT_FOUND",
        });
      }
      if (specifier === name && context.parentURL?.endsWith("/blob-store-gs.ts")) {
        throw Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  return name;
}

test("gs service account operations need only the storage SDK and emit no warnings", async (t) => {
  onlyBundledStorage(t);
  const warn = t.mock.method(console, "warn", () => {});
  const { store } = await openStub(t);
  const bytes = Buffer.from("service account");
  const hash = await store.put(bytes);
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
  const link = await store.share(hash, { expiresInS: 600 });
  assert.ok(new URL(link.url).searchParams.has("X-Goog-Signature"));
  assert.equal(warn.mock.callCount(), 0);
});

test("gs reports the exact missing identity peer and install command", async (t) => {
  const name = onlyBundledStorage(t);
  const version = "^11.4.1";
  const install = `npm install ${name}@${version}`;
  await assert.rejects(openBlobStore(uri, { credentialSources: [source({ kind: "identity" })] }), {
    kind: "unsupported",
    message: `A gs store needs ${name} ${version}; install it with: ${install}`,
    details: { packages: [{ name, version }], install },
  });
});

async function openFederated(t: TestContext, identity?: string, impersonate?: string) {
  const { adapter, adc, endpoint, stats, knobs, place } = await gsStub(t);
  const dir = await tempDir("gs-adc");
  const file = join(dir, "credentials.json");
  const subject = join(dir, "subject");
  await writeFile(subject, "fixture-subject");
  await writeFile(
    file,
    JSON.stringify({
      type: "external_account",
      audience:
        "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/providers/provider",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: endpoint + "/token",
      credential_source: { file: subject },
      ...(impersonate
        ? {
            service_account_impersonation_url: `${endpoint}/serviceAccounts/${impersonate}:generateAccessToken`,
          }
        : {}),
    }),
  );
  const saved = process.env;
  process.env = {
    ...saved,
    GOOGLE_APPLICATION_CREDENTIALS: file,
    GOOGLE_CLOUD_PROJECT: "gs-tests",
  };
  t.after(async () => {
    process.env = saved;
    await cleanup(dir);
  });
  const store = await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources: [source({ kind: "identity", identity })],
  });
  return { store: store as Required<BlobStore>, adc, stats, knobs, place };
}

test("gs exchanges ADC again after expiry during put and describes only the renewed identity", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { store, adc, stats } = await openFederated(t);
  assert.deepEqual((await store.describe()).expiresAt, new Date(now + 3600000));
  adc.expire = true;
  const bytes = new Uint8Array([1, 2, 3]);
  const hash = await store.put(bytes);
  assert.equal(hash, sha256Hex(bytes));
  assert.deepEqual(await store.get(hash), bytes);
  assert.equal(stats.received, 2 * bytes.length);
  assert.equal(stats.writes, 1);
  assert.equal(adc.exchanges, 2);
  assert.equal(adc.renewed, 1);
  const description = await store.describe();
  assert.equal(description.auth, "identity");
  assert.equal(description.identity, "Application Default Credentials");
  assert.deepEqual(description.expiresAt, new Date(now + 7200000));
  assert.doesNotMatch(JSON.stringify(description), /fixture-|access_token/);
});

test("gs reports expired with ADC renewal guidance if a new exchange fails", async (t) => {
  const { store, adc, stats } = await openFederated(t, "workload");
  adc.expire = true;
  adc.reject = true;
  await assert.rejects(store.put(new Uint8Array([4, 5, 6])), {
    kind: "expired",
    message: /gcloud auth application-default login/,
    details: { store: uri, operation: "put", identity: "workload" },
  });
  assert.equal(adc.exchanges, 2);
  assert.equal(stats.writes, 0);
});

test("gs reports expired if the SDK cannot refresh ADC just before put", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { store, adc, stats } = await openFederated(t, "workload");
  t.mock.timers.setTime(now + 3599000);
  adc.reject = true;
  await assert.rejects(store.put(new Uint8Array([7])), {
    kind: "expired",
    message: /gcloud auth application-default login/,
    details: { store: uri, operation: "put", identity: "workload" },
  });
  assert.equal(adc.exchanges, 2);
  assert.equal(stats.signed, 0);
});

test("gs reports expired if ADC refresh fails after resumable session creation", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { store, adc, stats } = await openFederated(t, "workload");
  adc.onSession = () => {
    t.mock.timers.setTime(now + 3599000);
    adc.reject = true;
  };
  await assert.rejects(store.put(new Uint8Array([8])), {
    kind: "expired",
    message: /gcloud auth application-default login/,
    details: { store: uri, operation: "put", identity: "workload" },
  });
  assert.equal(adc.exchanges, 2);
  assert.equal(stats.signed, 1);
  assert.equal(stats.writes, 0);
});

test("gs does not send a large blob the bucket holds", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = new Uint8Array(6 * 1024 * 1024).fill(7);
  const hash = await store.put(bytes);
  const { received } = stats;
  assert.equal(await store.put(bytes), hash);
  assert.equal(stats.received, received);
  const other = new Blob([new Uint8Array(bytes.length).fill(8)]).stream();
  await assert.rejects(store.putStream(hash, other, { size: bytes.length }), {
    kind: "hash_mismatch",
  });
});

const big = new Uint8Array(24 * 1024 * 1024).fill(3);
const reason = new Error("stop");

async function pausingSource(size: number, paused: PromiseWithResolvers<void>) {
  const hash = sha256Hex(big.subarray(0, size));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent >= size / 2) {
        paused.resolve();
        await new Promise(() => {});
      }
      controller.enqueue(big.subarray(sent, sent + 1024 * 1024));
      sent += 1024 * 1024;
    },
  });
  return { hash, body };
}

test("gs abort during putStream rejects with the reason, cancels the session and leaves nothing", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const paused = Promise.withResolvers<void>();
  const { hash, body } = await pausingSource(big.length, paused);
  const controller = new AbortController();
  const result = store.putStream(hash, body, { size: big.length, signal: controller.signal });
  const settled = assert.rejects(result, (error) => error === reason);
  await paused.promise;
  controller.abort(reason);
  await settled;
  assert.equal(stats.created, 1);
  assert.equal(stats.deleted, 1);
  assert.equal(stats.writes, 0);
  assert.equal(await store.has(hash), false);
});

test("gs aborted calls reject, in flight or before they start", async (t) => {
  const { adapter, place } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = new Uint8Array(4 * 1024 * 1024).fill(5);
  const hash = sha256Hex(bytes);
  await place(hash, bytes);
  const early = AbortSignal.abort(reason);
  await assert.rejects(store.get(hash, { signal: early }), (error) => error === reason);
  await assert.rejects(store.has(hash, { signal: early }), (error) => error === reason);
  await assert.rejects(store.put(bytes, { signal: early }), (error) => error === reason);
  const controller = new AbortController();
  const stream = await store.getStream(hash, { signal: controller.signal });
  const reader = stream.getReader();
  await reader.read();
  controller.abort(reason);
  await assert.rejects(
    (async () => {
      for (;;) if ((await reader.read()).done) return;
    })(),
    (error) => error === reason,
  );
});

async function silentServer(t: TestContext) {
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  return "http://127.0.0.1:" + address.port;
}

test("gs fails a call to a server that never answers after the idle timeout", async (t) => {
  const endpoint = await silentServer(t);
  const store = await openBlobStore(uri, {
    adapters: [createGsAdapter(endpoint)],
    credentialSources,
    idleTimeoutMs: 500,
  });
  const hash = "a".repeat(64);
  for (const call of [() => store.has(hash), () => store.get(hash)]) {
    const started = Date.now();
    await assert.rejects(call(), { kind: "unavailable", details: { timeoutMs: 500 } });
    assert.ok(Date.now() - started < 3000);
  }
});

test("gs does not cut off a download that keeps making progress", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources,
    idleTimeoutMs: 500,
  });
  const bytes = Buffer.from("fourteen bytes");
  const hash = await store.put(bytes);
  stats.dribbleMs = 150;
  const started = Date.now();
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
  assert.ok(Date.now() - started > 1500);
});

test("gs succeeds when the abort lands after the final request committed", async (t) => {
  const { adapter, stats, adc } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = Buffer.from("committed before the abort");
  const controller = new AbortController();
  adc.onCommit = () => controller.abort(reason);
  assert.equal(await store.put(bytes, { signal: controller.signal }), sha256Hex(bytes));
  assert.equal(stats.writes, 1);
  assert.equal(stats.deleted, 0);
  assert.equal(await store.has(sha256Hex(bytes)), true);
});

async function tunnel(t: TestContext) {
  const seen: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, socket, head) => {
    seen.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => {
    proxy.close();
    proxy.closeAllConnections();
    await once(proxy, "close");
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  const saved = { ...process.env };
  for (const name of Object.keys(process.env)) if (/proxy/i.test(name)) delete process.env[name];
  process.env.HTTP_PROXY = "http://127.0.0.1:" + address.port;
  t.after(() => {
    for (const name of Object.keys(process.env)) if (/proxy/i.test(name)) delete process.env[name];
    for (const [name, value] of Object.entries(saved)) {
      if (/proxy/i.test(name) && value !== undefined) process.env[name] = value;
    }
  });
  return seen;
}

test("gs sends SDK requests through the proxy agent, not through a custom fetch", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const seen = await tunnel(t);
  const calls: string[] = [];
  const store = await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources,
    fetch: (input, init) => {
      calls.push(String(input));
      return fetch(input, init);
    },
  });
  const bytes = Buffer.from("through the proxy");
  const hash = await store.put(bytes);
  assert.equal(await store.has(hash), true);
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
  assert.ok(seen.length > 0);
  assert.deepEqual(calls, []);
  assert.equal(stats.writes, 1);
});

test("gs cancels an aborted upload's session through the proxy agent", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const seen = await tunnel(t);
  const calls: string[] = [];
  const store = await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources,
    fetch: (input, init) => {
      calls.push(String(input));
      return fetch(input, init);
    },
  });
  const paused = Promise.withResolvers<void>();
  const { hash, body } = await pausingSource(big.length, paused);
  const controller = new AbortController();
  const result = store.putStream(hash, body, { size: big.length, signal: controller.signal });
  const settled = assert.rejects(result, (error) => error === reason);
  await paused.promise;
  controller.abort(reason);
  await settled;
  assert.ok(seen.length > 0);
  assert.deepEqual(calls, []);
  assert.equal(stats.created, 1);
  assert.equal(stats.deleted, 1);
});

test("gs keeps the idle timeout on requests that use a proxy agent", async (t) => {
  const endpoint = await silentServer(t);
  const seen = await tunnel(t);
  const store = await openBlobStore(uri, {
    adapters: [createGsAdapter(endpoint)],
    credentialSources,
    idleTimeoutMs: 500,
  });
  const started = Date.now();
  await assert.rejects(store.has("a".repeat(64)), {
    kind: "unavailable",
    details: { timeoutMs: 500 },
  });
  assert.ok(Date.now() - started < 3000);
  assert.ok(seen.length > 0);
});

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

test("gs getRangeUnverified sends only the named range", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  assert.ok(store.getRangeUnverified);
  const bytes = new Uint8Array(1024 * 1024).map((_, i) => (i * 7 + (i >> 8)) % 251);
  const hash = await store.put(bytes);
  stats.sent = 0;
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(hash, { offset: 1000, length: 500 })),
    bytes.subarray(1000, 1500),
  );
  assert.equal(stats.sent, 500);
  stats.sent = 0;
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(hash, { offset: bytes.length - 100 })),
    bytes.subarray(-100),
  );
  assert.equal(stats.sent, 100);
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(hash, { offset: bytes.length - 10, length: 500 })),
    bytes.subarray(-10),
  );
  stats.sent = 0;
  for (const range of [{ offset: bytes.length }, { offset: bytes.length + 9, length: 4 }])
    assert.deepEqual(await bytesOf(await store.getRangeUnverified(hash, range)), new Uint8Array());
  assert.equal(stats.sent, 0);
});

test("gs getRangeUnverified reads an empty blob as empty and an absent blob as not_found", async (t) => {
  const { adapter } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  assert.ok(store.getRangeUnverified);
  const empty = await store.put(new Uint8Array());
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(empty, { offset: 0, length: 5 })),
    new Uint8Array(),
  );
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(empty, { offset: 3 })),
    new Uint8Array(),
  );
  const absent = sha256Hex(new TextEncoder().encode("absent"));
  await assert.rejects(store.getRangeUnverified(absent, { offset: 0 }), { kind: "not_found" });
});

test("gs stat gives a blob's length and write time without downloading it", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = new Uint8Array(1234).fill(3);
  const before = Date.now() - 2000;
  const hash = await store.put(bytes);
  const sent = stats.sent;
  const info = await store.stat(hash);
  assert.equal(info.size, bytes.length);
  assert.ok(info.modifiedAt !== undefined && info.modifiedAt >= before);
  assert.equal(stats.sent, sent);
});

test("gs stat of an absent blob is not_found", async (t) => {
  const { adapter } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  await assert.rejects(store.stat("0".repeat(64)), { kind: "not_found" });
});

async function all<T>(items: AsyncIterable<T>) {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

async function openStub(t: TestContext) {
  const stub = await gsStub(t);
  stub.knobs.publicKeys.set(serviceAccount.clientEmail, publicKey);
  const store = (await openBlobStore(uri, {
    adapters: [stub.adapter],
    credentialSources,
  })) as Required<BlobStore>;
  return { ...stub, store };
}

test("gs lists every blob across pages with sizes and generations", async (t) => {
  const { store, place, stats, knobs } = await openStub(t);
  knobs.pageSize = 2;
  const sizes = new Map<string, number>();
  for (let i = 1; i <= 5; i++) {
    const bytes = new Uint8Array(i * 3).fill(i);
    const hash = sha256Hex(bytes);
    sizes.set(hash, bytes.length);
    await place(hash, bytes);
  }
  const hashes: string[] = [];
  for await (const hash of store.list()) hashes.push(hash);
  assert.deepEqual(hashes.sort(), [...sizes.keys()].sort());
  assert.ok(stats.pages > 1);
  const entries = [];
  for await (const entry of store.listEntries()) entries.push(entry);
  assert.equal(entries.length, 5);
  const generations = new Set<string | undefined>();
  for (const { hash, identity, size } of entries) {
    assert.equal(size, sizes.get(hash));
    assert.match(identity.generation ?? "", /^\d+$/);
    assert.equal(identity.etag, undefined);
    assert.ok(identity.modifiedAt > 0);
    generations.add(identity.generation);
  }
  assert.equal(generations.size, 5);
});

test("gs removeIf keeps a blob rewritten between the check and the delete", async (t) => {
  const { store, place, knobs } = await openStub(t);
  const bytes = Buffer.from("first");
  const hash = sha256Hex(bytes);
  await place(hash, bytes);
  const { identity } = (await all(store.listEntries()))[0]!;
  knobs.onBeforeDelete = async () => {
    knobs.onBeforeDelete = undefined;
    await place(hash, Buffer.from("second"));
  };
  assert.deepEqual(await store.removeIf(hash, { unchangedSince: identity }), {
    status: "kept",
    reason: "changed",
  });
  assert.equal(knobs.deletes[0]?.ifGenerationMatch, identity.generation);
  assert.ok(await store.has(hash));
  const { identity: now, size } = (await all(store.listEntries()))[0]!;
  assert.equal(size, "second".length);
  assert.notEqual(now.generation, identity.generation);
});

test("gs removeIf keeps missing and newer blobs and removes unchanged ones", async (t) => {
  const { store, place } = await openStub(t);
  assert.deepEqual(await store.removeIf("0".repeat(64), { notWrittenAfter: Date.now() }), {
    status: "kept",
    reason: "missing",
  });
  const bytes = Buffer.from("held");
  const hash = sha256Hex(bytes);
  await place(hash, bytes);
  const { identity } = (await all(store.listEntries()))[0]!;
  assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: identity.modifiedAt - 1 }), {
    status: "kept",
    reason: "newer",
  });
  assert.ok(await store.has(hash));
  assert.deepEqual(await store.removeIf(hash, { unchangedSince: identity }), {
    status: "removed",
  });
  assert.equal(await store.has(hash), false);
});

test("gs remove reports whether a blob was there", async (t) => {
  const { store, place } = await openStub(t);
  const bytes = Buffer.from("gone soon");
  const hash = sha256Hex(bytes);
  await place(hash, bytes);
  assert.equal(await store.remove(hash), true);
  assert.equal(await store.has(hash), false);
  assert.equal(await store.remove(hash), false);
});

test("gs describe reports list and remove as unknown, then what a call learned", async (t) => {
  const { store, stats, place } = await openStub(t);
  const unknown = { state: "unknown", learnedBy: "adapter" };
  let { operations } = await store.describe();
  assert.deepEqual(operations.list, { ...unknown, resumes: true });
  assert.deepEqual(operations.remove, unknown);
  const bytes = Buffer.from("described");
  const hash = sha256Hex(bytes);
  await place(hash, bytes);
  assert.deepEqual(await all(store.list()), [hash]);
  assert.equal(await store.remove(hash), true);
  ({ operations } = await store.describe());
  const allowed = { state: "allowed", learnedBy: "probe" };
  assert.deepEqual(operations.list, { ...allowed, resumes: true });
  assert.deepEqual(operations.remove, allowed);
  stats.status = 403;
  await assert.rejects(all(store.list()), { kind: "forbidden" });
  ({ operations } = await store.describe());
  assert.deepEqual(operations.list, { state: "denied", learnedBy: "probe", resumes: true });
});

const shareBytes = Buffer.from("shared bytes");
const shareHash = sha256Hex(shareBytes);

test("gs share signs a V4 link locally with a service account key", async (t) => {
  const { store, place, endpoint, knobs, stats } = await openStub(t);
  await place(shareHash, shareBytes);
  const link = await store.share(shareHash, { expiresInS: 600 });
  assert.equal(link.expiresInS, 600);
  assert.equal(link.limitedBy, undefined);
  assert.equal(knobs.signBlobCalls, 0);
  const url = new URL(link.url);
  assert.equal(url.origin, endpoint);
  assert.equal(url.pathname, `/my-bucket/pre/sha256/${shareHash}`);
  assert.equal(url.searchParams.get("X-Goog-Algorithm"), "GOOG4-RSA-SHA256");
  assert.equal(url.searchParams.get("X-Goog-Expires"), "600");
  assert.equal(url.searchParams.get("X-Goog-SignedHeaders"), "host");
  assert.ok(
    url.searchParams.get("X-Goog-Credential")?.startsWith(serviceAccount.clientEmail + "/"),
  );
  const response = await fetch(link.url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), shareBytes);
  assert.equal(stats.shared, 1);
  const signature = url.searchParams.get("X-Goog-Signature") ?? "";
  url.searchParams.set("X-Goog-Signature", (signature[0] === "0" ? "1" : "0") + signature.slice(1));
  assert.equal((await fetch(url)).status, 403);
});

test("gs share shortens the link to a service account's expiresAt", async (t) => {
  const { adapter, place } = await gsStub(t);
  const sources = [source({ ...serviceAccount, expiresAt: new Date(Date.now() + 100_000) })];
  const store = (await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources: sources,
  })) as Required<BlobStore>;
  await place(shareHash, shareBytes);
  const link = await store.share(shareHash, { expiresInS: 3600 });
  assert.ok(link.expiresInS <= 100 && link.expiresInS >= 98, String(link.expiresInS));
  assert.equal(link.limitedBy, "credential");
  assert.equal(new URL(link.url).searchParams.get("X-Goog-Expires"), String(link.expiresInS));
});

test("gs share signs through IAM signBlob for an identity", async (t) => {
  const { store, place, knobs } = await openFederated(t, undefined, "signer@example.invalid");
  await place(shareHash, shareBytes);
  assert.equal((await store.describe()).operations.share.maxExpiresInS, 43200);
  await assert.rejects(store.share(shareHash, { expiresInS: 43201 }), { kind: "invalid_input" });
  const link = await store.share(shareHash, { expiresInS: 900 });
  assert.equal(knobs.signBlobCalls, 1);
  assert.equal(link.expiresInS, 900);
  assert.equal(link.limitedBy, undefined);
  const response = await fetch(link.url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), shareBytes);
});

test("gs share fails unsupported for a credential that cannot sign", async (t) => {
  const { store, place, knobs } = await openFederated(t);
  await place(shareHash, shareBytes);
  await assert.rejects(store.share(shareHash, { expiresInS: 60 }), {
    kind: "unsupported",
    details: {
      store: uri,
      operation: "share",
      identity: "Application Default Credentials",
    },
  });
  assert.equal(knobs.signBlobCalls, 0);
});

test("gs share fails forbidden when signBlob is refused", async (t) => {
  const { store, place, knobs } = await openFederated(t, undefined, "signer@example.invalid");
  await place(shareHash, shareBytes);
  knobs.refuseSignBlob = true;
  await assert.rejects(store.share(shareHash, { expiresInS: 60 }), {
    kind: "forbidden",
    details: { store: uri, operation: "share", identity: "signer@example.invalid", status: 403 },
  });
  const { operations } = await store.describe();
  assert.deepEqual(operations.share, {
    state: "denied",
    learnedBy: "probe",
    maxExpiresInS: 43200,
  });
});

test("gs share of an absent blob is not_found", async (t) => {
  const { store } = await openStub(t);
  await assert.rejects(store.share(shareHash, { expiresInS: 60 }), {
    kind: "not_found",
    details: {
      store: uri,
      operation: "share",
      identity: serviceAccount.clientEmail,
      hash: shareHash,
    },
  });
});

test("gs describe reports share as unknown, then what a share learned", async (t) => {
  const { store, place } = await openStub(t);
  await place(shareHash, shareBytes);
  const before = (await store.describe()).operations;
  assert.deepEqual(before.share, {
    state: "unknown",
    learnedBy: "adapter",
    maxExpiresInS: 604800,
  });
  await store.share(shareHash, { expiresInS: 60 });
  const after = (await store.describe()).operations;
  assert.deepEqual(after.share, { state: "allowed", learnedBy: "probe", maxExpiresInS: 604800 });
  assert.deepEqual(after, { ...before, share: after.share, ...{} });
});

test("gs retries get, has and a create-only put after a 503 and a 429", async (t) => {
  const { adapter, place, stats, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const held = Buffer.from("held bytes");
  const heldHash = sha256Hex(held);
  await place(heldHash, held);
  const fresh = Buffer.from("fresh bytes");
  const freshHash = sha256Hex(fresh);
  const attempt = async <T>(call: () => Promise<T>, requests: number) => {
    knobs.requests = 0;
    knobs.failNext = [503, 429];
    const started = Date.now();
    const result = await call();
    assert.ok(Date.now() - started < 5000);
    assert.equal(knobs.requests, requests);
    assert.deepEqual(knobs.failNext, []);
    return result;
  };
  assert.deepEqual(Buffer.from(await attempt(() => store.get(heldHash), 3)), held);
  assert.equal(await attempt(() => store.has(heldHash), 3), true);
  assert.equal(await attempt(() => store.put(fresh), 4), freshHash);
  assert.equal(stats.writes, 1);
  assert.deepEqual(Buffer.from(await store.get(freshHash)), fresh);
});

test("gs retries at most 3 tries, then fails unavailable", async (t) => {
  const { adapter, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  knobs.failNext = [503, 503, 503, 503];
  const started = Date.now();
  await assert.rejects(store.has("0".repeat(64)), (error: unknown) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, "unavailable");
    assert.equal((error.details as { status?: number }).status, 503);
    return true;
  });
  assert.ok(Date.now() - started < 5000);
  assert.equal(knobs.requests, 3);
  assert.deepEqual(knobs.failNext, [503]);
});

test("gs retries a create-only put whose final request got a 503", async (t) => {
  const { adapter, stats, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = Buffer.from("retried final request");
  const hash = sha256Hex(bytes);
  knobs.failNext = [0, 503];
  assert.equal(await store.put(bytes), hash);
  assert.equal(stats.writes, 1);
  assert.equal(stats.created, 2);
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
});

test("gs does not retry a stream that cannot be read again, and stores nothing", async (t) => {
  const { adapter, stats, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = Buffer.from("one-shot bytes");
  const hash = sha256Hex(bytes);
  knobs.failNext = [0, 503];
  await assert.rejects(
    store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
    (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unavailable");
      assert.equal(error.details?.status, 503);
      return true;
    },
  );
  assert.equal(stats.writes, 0);
  assert.equal(stats.created, 1);
  assert.equal(await store.has(hash), false);
  await store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length });
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
});

test("gs retries get, has, list and a create-only put after a dropped connection", async (t) => {
  const { adapter, place, stats, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const held = Buffer.from("held bytes");
  const heldHash = sha256Hex(held);
  await place(heldHash, held);
  const fresh = Buffer.from("fresh bytes");
  const freshHash = sha256Hex(fresh);
  const attempt = async <T>(call: () => Promise<T>, requests: number) => {
    knobs.requests = 0;
    knobs.failNext = [-1, -1];
    const started = Date.now();
    const result = await call();
    assert.ok(Date.now() - started < 5000);
    assert.equal(knobs.requests, requests);
    assert.deepEqual(knobs.failNext, []);
    return result;
  };
  assert.deepEqual(Buffer.from(await attempt(() => store.get(heldHash), 3)), held);
  assert.equal(await attempt(() => store.has(heldHash), 3), true);
  const listed = await attempt(() => all(store.list!()), 3);
  assert.deepEqual(listed, [heldHash]);
  assert.equal(await attempt(() => store.put(fresh), 4), freshHash);
  assert.equal(stats.writes, 1);
  assert.equal(stats.created, 1);
  assert.deepEqual(Buffer.from(await store.get(freshHash)), fresh);
});

test("gs fails unavailable after a dropped connection on every try", async (t) => {
  const { adapter, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  knobs.failNext = [-1, -1, -1, -1];
  const started = Date.now();
  await assert.rejects(store.has("0".repeat(64)), { kind: "unavailable" });
  assert.ok(Date.now() - started < 5000);
  assert.equal(knobs.requests, 3);
  assert.deepEqual(knobs.failNext, [-1]);
  knobs.requests = 0;
  knobs.failNext = [-1, -1, -1, -1];
  await assert.rejects(store.put(Buffer.from("never stored")), { kind: "unavailable" });
  assert.equal(knobs.requests, 3);
  assert.deepEqual(knobs.failNext, [-1]);
});

test("gs stops retrying a dropped connection when the caller aborts", async (t) => {
  const { adapter, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const stop = new Error("stop");
  const controller = new AbortController();
  knobs.failNext = [-1, -1, -1];
  setTimeout(() => controller.abort(stop), 50);
  const started = Date.now();
  await assert.rejects(
    store.has("0".repeat(64), { signal: controller.signal }),
    (error) => error === stop,
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(knobs.requests, 1);
});

test("gs does not read a putStream body twice after a dropped connection", async (t) => {
  const { adapter, stats, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = Buffer.from("one-shot bytes");
  const hash = sha256Hex(bytes);
  knobs.failNext = [0, -1];
  await assert.rejects(
    store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
    (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unavailable");
      return true;
    },
  );
  assert.equal(stats.writes, 0);
  assert.equal(stats.created, 1);
  assert.equal(await store.has(hash), false);
});

test("gs keeps one object when an upload's answer was lost after it was stored", async (t) => {
  const { adapter, stats, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const bytes = Buffer.from("stored, answer lost");
  const hash = sha256Hex(bytes);
  knobs.dropAfterCommit = 1;
  assert.equal(await store.put(bytes), hash);
  assert.equal(stats.writes, 1);
  assert.equal(stats.created, 2);
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);

  const streamed = Buffer.from("streamed, answer lost");
  const streamedHash = sha256Hex(streamed);
  knobs.dropAfterCommit = 1;
  await store.putStream(streamedHash, new Blob([streamed]).stream(), { size: streamed.length });
  assert.equal(stats.writes, 2);
  assert.deepEqual(Buffer.from(await store.get(streamedHash)), streamed);
});

test("gs retries named files' records after a dropped connection", async (t) => {
  const { adapter, knobs } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  const records = recordsOf(store);
  assert.ok(records);
  const body = Buffer.from("record body");
  knobs.failNext = [-1];
  await records.put("some/record", body);
  assert.deepEqual(knobs.failNext, []);
  knobs.failNext = [-1, -1];
  knobs.requests = 0;
  assert.deepEqual(Buffer.from((await records.get("some/record")) ?? []), body);
  assert.equal(knobs.requests, 3);
  knobs.failNext = [-1];
  assert.deepEqual((await records.list("some/")).keys, ["some/record"]);
  knobs.failNext = [-1];
  await records.remove("some/record");
  assert.equal(await records.get("some/record"), undefined);
});

test("gs refused connection is retried", async () => {
  const closed = createServer();
  closed.listen(0, "127.0.0.1");
  await once(closed, "listening");
  const address = closed.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  closed.close();
  await once(closed, "close");
  const store = await openBlobStore(uri, {
    adapters: [createGsAdapter("http://127.0.0.1:" + address.port)],
    credentialSources,
  });
  const started = Date.now();
  await assert.rejects(store.has("0".repeat(64)), { kind: "unavailable" });
  assert.ok(Date.now() - started >= 550);
});

test("gs: idle timeout, failed credentials and 4xx answers are not retried", async (t) => {
  const endpoint = await silentServer(t);
  const idle = await openBlobStore(uri, {
    adapters: [createGsAdapter(endpoint)],
    credentialSources,
    idleTimeoutMs: 300,
  });
  const started = Date.now();
  await assert.rejects(idle.has("a".repeat(64)), {
    kind: "unavailable",
    details: { timeoutMs: 300 },
  });
  assert.ok(Date.now() - started < 900);

  const { adapter, knobs, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  for (const [status, kind] of [
    [401, "expired"],
    [400, "unavailable"],
    [403, "forbidden"],
  ] as const) {
    stats.status = status;
    knobs.requests = 0;
    await assert.rejects(store.has("0".repeat(64)), { kind });
    assert.equal(knobs.requests, 1);
  }
});
