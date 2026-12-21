import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { CredentialAnswer } from "../src/blob-store.ts";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CEILING, measureRoundTrip, SIZES } from "./helpers/memory.ts";

const uri = "az://account/container/pre";
const key: CredentialAnswer = {
  kind: "keys",
  accountKey: Buffer.alloc(32, 42).toString("base64"),
  identity: "alice",
};
const sources = (answer: CredentialAnswer) => [
  {
    name: "test",
    async resolve() {
      return answer;
    },
  },
];
const open = (stub: Awaited<ReturnType<typeof azStub>>, answer: CredentialAnswer = key) =>
  openBlobStore(uri, {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: sources(answer),
  });

test("az passes the store suite over the Azure SDK transport", async (t) => {
  const stub = await azStub(t);
  const report = await runStoreSuite({
    adapter: createAzAdapter(stub.transport),
    uri,
    credentialSources: sources(key),
    place: stub.place,
  });
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.match(stub.state.auth, /^SharedKey account:/);
});

test("az commits only absent keys and leaves an existing object untouched", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = Uint8Array.of(1, 2, 3);
  const hash = await store.put(bytes);
  assert.equal(await store.put(bytes), hash);
  assert.equal(stub.state.condition, "*");
  assert.equal(stub.state.commits, 1);
  assert.deepEqual(await store.get(hash), bytes);
});

test("az streams 48 MiB both ways within a 16 MiB in-flight window", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const chunk = Buffer.alloc(256 * 1024, 42);
  const size = 48 * 1024 * 1024;
  const limit = 16 * 1024 * 1024;
  const digest = createHash("sha256");
  for (let n = 0; n < size; n += chunk.length) digest.update(chunk);
  const hash = digest.digest("hex");
  let produced = 0;
  await store.putStream(
    hash,
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced === size) return controller.close();
        produced += chunk.length;
        assert.ok(produced - stub.state.received <= limit);
        controller.enqueue(Buffer.from(chunk));
      },
    }),
    { size },
  );
  assert.equal(stub.state.received, size);
  const reader = (await store.getStream(hash)).getReader();
  let consumed = 0;
  for (;;) {
    const { done, value } = await reader.read();
    assert.ok(stub.state.sent - consumed <= limit);
    if (done) break;
    consumed += value.length;
  }
  assert.equal(consumed, size);
});

test("az sends the SAS and describes the earlier of se and explicit expiry", async (t) => {
  const stub = await azStub(t);
  const token = "?se=2099-01-01T00%3A00%3A00Z&sig=test";
  const store = await open(stub, { kind: "sas", token });
  const hash = await store.put(Uint8Array.of(7));
  assert.deepEqual(await store.get(hash), Uint8Array.of(7));
  assert.equal(stub.state.sig, "test");
  assert.equal(stub.state.auth, "");
  const info = await store.describe();
  assert.equal(info.auth, "sas");
  assert.deepEqual(info.expiresAt, new Date("2099-01-01"));
  const expiresAt = new Date("2098-01-01");
  const earlier = await open(stub, { kind: "sas", token: token.slice(1), expiresAt });
  assert.deepEqual((await earlier.describe()).expiresAt, expiresAt);
});

test("az distinguishes missing, forbidden, expired and absent credentials by operation and identity", async (t) => {
  const stub = await azStub(t);
  const adapter = createAzAdapter(stub.transport);
  const expected = (kind: string, operation: string, identity: string) => (error: unknown) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, kind);
    assert.equal(error.details.store, uri);
    assert.equal(error.details.operation, operation);
    assert.equal(error.details.identity, identity);
    if (kind === "unauthenticated") assert.match(error.message, /keys, sas/);
    return true;
  };
  await assert.rejects(
    openBlobStore(uri, { adapters: [adapter] }),
    expected("unauthenticated", "open", "anonymous"),
  );
  await assert.rejects(open(stub, { kind: "bearer", token: "other" }), {
    kind: "credential_failed",
    message: /keys, sas/,
  });
  await assert.rejects(
    open(stub, { kind: "sas", token: "sig=test&se=2001-01-01", identity: "bob" }),
    expected("expired", "open", "bob"),
  );
  const store = await open(stub);
  await assert.rejects(store.get("0".repeat(64)), expected("not_found", "get", "alice"));
  stub.state.forbidden = true;
  await assert.rejects(store.has("0".repeat(64)), expected("forbidden", "has", "alice"));
});

test("az round-trips a blob larger than the memory ceiling", async (t) => {
  const store = await open(await azStub(t));
  const dir = await tempDir("az-memory-");
  t.after(() => cleanup(dir));
  assert.ok(SIZES[0] > CEILING);
  const { peak } = await measureRoundTrip(store, SIZES[0], dir);
  assert.ok(peak < CEILING);
});
