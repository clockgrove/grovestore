import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  type BlobStore,
  type CredentialAnswer,
  openBlobStore,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { sha256Hex } from "../src/sha256.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

const enc = new TextEncoder();
const blobs = Array.from({ length: 7 }, (_, i) => enc.encode(`blob ${i}`));
const LOW = "0".repeat(64);

interface Opened {
  store: Required<BlobStore>;
  place: (hash: string, bytes: Uint8Array) => Promise<void> | void;
  seeks: () => string[];
  prefix: string;
}

const adapters: Record<string, (t: TestContext) => Promise<Opened>> = {
  async file(t) {
    const dir = await tempDir("list-after-");
    t.after(() => cleanup(dir));
    const store = await openBlobStore(pathToFileURL(dir).href);
    return {
      store: store as Required<BlobStore>,
      place: async (_hash, bytes) => void (await store.put(bytes)),
      seeks: () => [],
      prefix: "",
    };
  },
  async s3() {
    const stub = createS3Stub("aws");
    stub.pageSize = 2;
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(createS3Adapter({ requestHandler: stub }))
      .registerCredentialSource({
        name: "keys",
        resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
      })
      .open("s3://bucket/pre/fix");
    return {
      store: store as Required<BlobStore>,
      place: (hash, bytes) => stub.plant(`pre/fix/sha256/${hash}`, bytes),
      seeks: () => stub.requests.flatMap((r) => r.query["start-after"] ?? []),
      prefix: "pre/fix",
    };
  },
  async az(t) {
    const stub = await azStub(t);
    stub.state.pageSize = 2;
    const key: CredentialAnswer = {
      kind: "accountKey",
      accountKey: Buffer.alloc(32, 42).toString("base64"),
      identity: "alice",
    };
    const store = await openBlobStore("az://account/container/pre", {
      adapters: [createAzAdapter(stub.transport)],
      credentialSources: [{ name: "test", resolve: async () => key }],
    });
    return {
      store: store as Required<BlobStore>,
      place: stub.place,
      seeks: () => stub.state.startFroms,
      prefix: "pre",
    };
  },
  async gs(t) {
    const stub = await gsStub(t);
    stub.knobs.pageSize = 2;
    const account = {
      kind: "serviceAccount" as const,
      projectId: "gs-tests",
      clientEmail: "test@example.invalid",
      privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ format: "pem", type: "pkcs8" })
        .toString(),
    };
    stub.knobs.publicKeys.set(
      account.clientEmail,
      (await import("node:crypto"))
        .createPublicKey(account.privateKey)
        .export({ format: "pem", type: "spki" })
        .toString(),
    );
    const store = await openBlobStore("gs://my-bucket/pre", {
      adapters: [stub.adapter],
      credentialSources: [{ name: "gs", resolve: async () => account }],
    });
    return {
      store: store as Required<BlobStore>,
      place: stub.place,
      seeks: () => stub.knobs.startOffsets,
      prefix: "pre",
    };
  },
};

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const item of items) found.push(item);
  return found;
}

for (const [name, open] of Object.entries(adapters)) {
  test(`${name} resumes list and listEntries after a hash`, async (t) => {
    const { store, place, seeks, prefix } = await open(t);
    const sorted: string[] = [];
    for (const bytes of blobs) {
      const hash = sha256Hex(bytes);
      sorted.push(hash);
      await place(hash, bytes);
    }
    sorted.sort();

    assert.equal((await store.describe()).operations.list.resumes, true);
    assert.deepEqual(await collect(store.list({ after: sorted[2] })), sorted.slice(3));
    const entries = await collect(store.listEntries({ after: sorted[2] }));
    assert.deepEqual(
      entries.map((entry) => entry.hash),
      sorted.slice(3),
    );
    assert.deepEqual(await collect(store.list({ after: LOW })), sorted);
    assert.deepEqual(await collect(store.list({ after: sorted[6] })), []);
    if (name !== "file") {
      assert.ok(seeks().includes(`${prefix}/sha256/${sorted[2]}`), JSON.stringify(seeks()));
    }

    await assert.rejects(
      collect(store.list({ after: "ABC" })),
      (error) => error instanceof StoreError && error.kind === "invalid_input",
    );
  });
}

test("a backend without resumesList rejects after as unsupported", async (t) => {
  const dir = await tempDir("list-after-");
  t.after(() => cleanup(dir));
  const store = (await new StoreRegistry({ builtIns: false })
    .registerAdapter({
      scheme: "file",
      async open(uri, ctx) {
        const backend = await fileAdapter.open(uri, ctx);
        delete backend.resumesList;
        return backend;
      },
    })
    .open(pathToFileURL(dir).href)) as Required<BlobStore>;
  const hash = await store.put(enc.encode("one"));
  await assert.rejects(
    collect(store.list({ after: LOW })),
    (error) => error instanceof StoreError && error.kind === "unsupported",
  );
  assert.deepEqual(await collect(store.list()), [hash]);
});
