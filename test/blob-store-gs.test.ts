import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { type CredentialAnswer, openBlobStore, StoreError } from "../src/blob-store.ts";
import { gsAdapter } from "../src/blob-store-gs.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { CEILING, measureRoundTrip, SIZES } from "./helpers/memory.ts";

const uri = "gs://my-bucket/pre";
const keys = {
  kind: "keys" as const,
  projectId: "gs-tests",
  clientEmail: "test@example.invalid",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const source = (answer: CredentialAnswer) => ({
  name: "gs",
  async resolve() {
    return answer;
  },
});
const credentialSources = [source(keys)];

test("gs passes the store suite through the SDK and a stubbed transport", async (t) => {
  const { adapter, place, stats } = await gsStub(t);
  const report = await runStoreSuite({ adapter, uri, place, credentialSources });
  assert.deepEqual(
    report.checks.filter((check) => check.status === "failed"),
    [],
  );
  assert.equal(report.passed, true);
  assert.deepEqual(report.skipped, ["put unsupported", "list", "remove", "share"]);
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
    details: { store: uri, operation: "put", identity: keys.clientEmail, status: 412 },
  });
  assert.equal(stats.writes, 0);
});

test("gs refuses missing or unsupported auth and reports the credential identity", async () => {
  await assert.rejects(openBlobStore(uri, { adapters: [gsAdapter] }), {
    kind: "unauthenticated",
    details: { store: uri, operation: "open", identity: "anonymous", accepts: ["keys"] },
  });
  await assert.rejects(
    openBlobStore(uri, {
      adapters: [gsAdapter],
      credentialSources: [source({ kind: "bearer", token: "unused" })],
    }),
    { kind: "credential_failed", message: /accepted: keys/ },
  );
  await assert.rejects(
    openBlobStore(uri, {
      adapters: [gsAdapter],
      credentialSources: [source({ ...keys, expiresAt: new Date(0) })],
    }),
    {
      kind: "expired",
      details: { store: uri, operation: "open", identity: keys.clientEmail },
    },
  );
});

test("gs distinguishes missing, forbidden and lapsed credentials", async (t) => {
  const { adapter, stats } = await gsStub(t);
  const store = await openBlobStore(uri, { adapters: [adapter], credentialSources });
  assert.equal((await store.describe()).auth, "keys");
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
        identity: keys.clientEmail,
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
