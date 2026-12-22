import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { createAzAdapter } from "../src/blob-store-az.ts";
import {
  type BlobStore,
  openBlobStore,
  type StoreBackend,
  StoreError,
  StoreRegistry,
  type UploadLink,
} from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { azStub } from "./helpers/az-stub.ts";
import { gsStub } from "./helpers/gs-stub.ts";

const hash = sha256Hex(new TextEncoder().encode("browser upload"));

function customStore(backend: Partial<StoreBackend>): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter({
      scheme: "custom",
      async open() {
        return {
          async describe() {
            return { identity: "custom", auth: "none" };
          },
          async put() {
            throw new Error("unused");
          },
          async get() {
            return undefined;
          },
          async has() {
            return false;
          },
          ...backend,
        } as unknown as StoreBackend;
      },
    })
    .open("custom://bucket/pre");
}

const link = (expiresInS: number): UploadLink => ({
  url: "https://upload.example/blob",
  method: "PUT",
  headers: { "content-length": "5" },
  expiresAt: new Date(Date.now() + expiresInS * 1000),
  expiresInS,
});

test("uploadLink is reported unknown, learned from a call and denied on forbidden", async () => {
  let calls = 0;
  let deny = false;
  const store = await customStore({
    uploadMaxExpiresInS: 100,
    async uploadLink(_hash, options) {
      calls++;
      if (deny) throw new StoreError("forbidden", "no", { details: { operation: "upload" } });
      return link(options.expiresInS);
    },
  });
  assert.ok(store.uploadLink);
  assert.deepEqual((await store.describe()).operations.upload, {
    state: "unknown",
    learnedBy: "adapter",
    maxExpiresInS: 100,
  });
  const made = await store.uploadLink(hash, { size: 5, expiresInS: 60 });
  assert.equal(made.method, "PUT");
  assert.equal(made.expiresInS, 60);
  assert.deepEqual((await store.describe()).operations.upload, {
    state: "allowed",
    learnedBy: "probe",
    maxExpiresInS: 100,
  });
  deny = true;
  await assert.rejects(
    store.uploadLink(hash, { size: 5, expiresInS: 60 }),
    (e: StoreError) => e.kind === "forbidden",
  );
  assert.equal((await store.describe()).operations.upload.state, "denied");
  assert.equal(calls, 2);
});

test("uploadLink rejects bad input before the backend is called", async () => {
  let calls = 0;
  const store = await customStore({
    uploadMaxExpiresInS: 100,
    async uploadLink(_hash, options) {
      calls++;
      return link(options.expiresInS);
    },
  });
  const up = store.uploadLink!;
  const bad: [string, () => Promise<unknown>][] = [
    ["hash", () => up("nope", { size: 1, expiresInS: 10 })],
    ["size -1", () => up(hash, { size: -1, expiresInS: 10 })],
    ["size 1.5", () => up(hash, { size: 1.5, expiresInS: 10 })],
    ["expiresInS 0", () => up(hash, { size: 1, expiresInS: 0 })],
    ["expiresInS 101", () => up(hash, { size: 1, expiresInS: 101 })],
  ];
  for (const [name, run] of bad) {
    await assert.rejects(run(), (e: StoreError) => {
      assert.equal(e.kind, "invalid_input", name);
      if (name !== "hash") assert.equal(e.details?.operation, "upload", name);
      return true;
    });
  }
  const controller = new AbortController();
  const reason = new Error("stop");
  controller.abort(reason);
  await assert.rejects(
    up(hash, { size: 1, expiresInS: 10, signal: controller.signal }),
    (e) => e === reason,
  );
  assert.equal(calls, 0);
});

test("a store whose backend has no uploadLink reports upload unsupported", async () => {
  const store = await customStore({});
  assert.equal(store.uploadLink, undefined);
  assert.deepEqual((await store.describe()).operations.upload, {
    state: "unsupported",
    learnedBy: "adapter",
  });
});

test("az and gs report upload unsupported in describe()", async (t) => {
  const az = await azStub(t);
  const azStore = await openBlobStore("az://account/container/pre", {
    adapters: [createAzAdapter(az.transport)],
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
  const gs = await gsStub(t);
  const gsStore = await openBlobStore("gs://my-bucket/pre", {
    adapters: [gs.adapter],
    credentialSources: [
      {
        name: "gs",
        async resolve() {
          return {
            kind: "serviceAccount",
            projectId: "gs-tests",
            clientEmail: "test@example.invalid",
            privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
              .privateKey.export({ format: "pem", type: "pkcs8" })
              .toString(),
          };
        },
      },
    ],
  });
  for (const store of [azStore, gsStore]) {
    assert.equal(store.uploadLink, undefined);
    assert.deepEqual((await store.describe()).operations.upload, {
      state: "unsupported",
      learnedBy: "adapter",
    });
  }
});
