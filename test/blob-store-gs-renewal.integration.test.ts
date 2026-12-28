import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openBlobStore } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsUri as uri, openFederated } from "./helpers/gs-federated.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { googleAccount, googleSource } from "./helpers/store-fixture.ts";

async function resumableFile(t: TestContext) {
  const dir = await tempDir("gs-parts");
  t.after(() => cleanup(dir));
  const path = join(dir, "file");
  const bytes = new Uint8Array([1, 2, 3, 4]);
  await writeFile(path, bytes);
  return { path, bytes };
}

for (const step of ["first part", "compose"]) {
  test(`gs resumable putFile renews ADC once on a 401 during ${step}`, async (t) => {
    const { store, adc, knobs } = await openFederated(t);
    const { path, bytes } = await resumableFile(t);
    // Allow the existence check and, for compose, both part writes.
    knobs.failNext = step === "first part" ? [0, 401] : [0, 0, 0, 401];
    const hash = await store.putFile(path, { partSize: 2, onResumeToken: () => {} });
    assert.equal(hash, sha256Hex(bytes));
    assert.equal(adc.exchanges, 2);
    assert.equal(knobs.partUploads.length, 2);
    assert.equal(knobs.composes, 1);
    assert.deepEqual(await store.get(hash), bytes);
  });
}

test("gs resumable putFile reports expired after a second 401", async (t) => {
  const { store, adc, knobs } = await openFederated(t);
  const { path } = await resumableFile(t);
  knobs.failNext = [0, 401, 401];
  await assert.rejects(store.putFile(path, { partSize: 2, onResumeToken: () => {} }), {
    kind: "expired",
  });
  assert.equal(adc.exchanges, 2);
  assert.deepEqual(knobs.failNext, []);
  assert.equal(knobs.composes, 0);
});

test("gs resumable putFile reports expired on a fixed key 401", async (t) => {
  const { adapter, adc, knobs } = await gsStub(t);
  const serviceAccount = googleAccount();
  const store = await openBlobStore(uri, {
    adapters: [adapter],
    credentialSources: [googleSource(serviceAccount)],
  });
  const { path } = await resumableFile(t);
  knobs.failNext = [0, 401];
  await assert.rejects(store.putFile(path, { partSize: 2, onResumeToken: () => {} }), {
    kind: "expired",
    details: { store: uri, operation: "put", status: 401, identity: serviceAccount.clientEmail },
  });
  assert.equal(adc.exchanges, 0);
  assert.equal(knobs.requests, 2);
});
