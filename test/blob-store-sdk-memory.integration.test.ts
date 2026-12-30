import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openBlobStore } from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsUri } from "./helpers/gs-federated.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { assertFlatMemory, CEILING, measureRoundTrip, SIZES } from "./helpers/memory.ts";
import { googleAccount, googleSource } from "./helpers/store-fixture.ts";
import { vercelStub } from "./helpers/vercel-stub.ts";

async function fresh(t: TestContext) {
  const dir = await tempDir("blob-memory");
  t.after(() => cleanup(dir));
  return dir;
}

test("az round-trips a blob larger than the memory ceiling", async (t) => {
  const stub = await azStub(t);
  const store = await openBlobStore("az://account/container/pre", {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: [
      {
        name: "test",
        async resolve() {
          return {
            kind: "accountKey",
            accountKey: Buffer.alloc(32, 42).toString("base64"),
            identity: "alice",
          };
        },
      },
    ],
  });
  const dir = await fresh(t);
  assert.ok(SIZES[0] > CEILING);
  const { peak } = await measureRoundTrip(store, SIZES[0], dir);
  assert.ok(peak < CEILING);
});

test("gs transfers a blob larger than the memory ceiling in both directions", async (t) => {
  const { adapter } = await gsStub(t);
  const store = await openBlobStore(gsUri, {
    adapters: [adapter],
    credentialSources: [googleSource(googleAccount())],
  });
  const dir = await fresh(t);
  assert.ok(SIZES[0] > CEILING);
  const { peak } = await measureRoundTrip(store, SIZES[0], dir);
  assert.ok(peak < CEILING, `memory peaked at ${peak} bytes, ceiling ${CEILING}`);
});

test("vercel-blob transfers a blob larger than the memory ceiling in both directions", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore("vercel-blob://abc123/media", {
    credentialSources: [
      {
        name: "vercel",
        async resolve() {
          return { kind: "bearer", token: stub.token };
        },
      },
    ],
  });
  const dir = await fresh(t);
  const peaks: number[] = [];
  for (const size of SIZES) {
    const { peak } = await measureRoundTrip(store, size, dir);
    peaks.push(peak);
    assert.ok(stub.held().length > 0);
  }
  assertFlatMemory(SIZES, peaks);
  assert.equal(stub.openUploads(), 0);
});
