import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import {
  type BlobStore,
  type CredentialAnswer,
  type CredentialSource,
  memoryAdapter,
  openBlobStore,
  openFiles,
} from "../src/core.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const source = (answer: CredentialAnswer): CredentialSource[] => [
  { name: "test", resolve: async () => answer },
];

interface Opened {
  store: BlobStore;
  /** Paths of the records, where the backend keeps them on a local disk. */
  recordsRoot?: string;
}

const backends: [string, (t: TestContext) => Promise<Opened>][] = [
  ["memory", async () => ({ store: await openBlobStore("memory:") })],
  [
    "file",
    async (t) => {
      const root = await tempDir("files-concurrent");
      t.after(() => cleanup(root));
      const store = await openBlobStore(pathToFileURL(root).href, { adapters: [fileAdapter] });
      return { store, recordsRoot: join(root, "metadata") };
    },
  ],
  [
    "s3",
    async () => ({
      store: await openBlobStore("s3://bucket/pre/fix", {
        adapters: [createS3Adapter({ requestHandler: createS3Stub("aws") })],
        credentialSources: source({
          kind: "key",
          id: "AKIASTUBKEYID0123456",
          secret: "stub/Secret+Key/ThatMustNeverAppear0123456789",
        }),
      }),
    }),
  ],
  [
    "az",
    async (t) => {
      const stub = await azStub(t);
      return {
        store: await openBlobStore("az://account/container/pre", {
          adapters: [createAzAdapter(stub.transport)],
          credentialSources: source({
            kind: "accountKey",
            accountKey: Buffer.alloc(32, 42).toString("base64"),
            identity: "alice",
          }),
        }),
      };
    },
  ],
  [
    "gs",
    async (t) => {
      const { adapter } = await gsStub(t);
      const { generateKeyPairSync } = await import("node:crypto");
      return {
        store: await openBlobStore("gs://my-bucket/pre", {
          adapters: [adapter],
          credentialSources: source({
            kind: "serviceAccount",
            projectId: "gs-tests",
            clientEmail: "test@example.invalid",
            privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
              .privateKey.export({ format: "pem", type: "pkcs8" })
              .toString(),
          }),
        }),
      };
    },
  ],
];

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    out.push(entry.name);
    if (entry.isDirectory()) out.push(...(await walk(join(dir, entry.name))));
  }
  return out;
}

for (const [label, open] of backends) {
  test(`${label}: many writers under one name keep every entry`, async (t) => {
    const { store, recordsRoot } = await open(t);
    const files = openFiles(store);
    const name = "shared/report.txt";
    const different = Array.from({ length: 20 }, (_, i) => `content of writer ${i}`);
    const sameText = "identical content";
    const writes = [
      ...different.map((text) => files.put(bytes(text), { name })),
      ...Array.from({ length: 5 }, () => files.put(bytes(sameText), { name })),
    ];
    const entries = await Promise.all(writes);
    const texts = [...different, ...Array(5).fill(sameText)] as string[];

    const listed = await files.byName(name);
    assert.equal(new Set(listed.map((e) => e.id)).size, 25);
    assert.deepEqual(listed.map((e) => e.id).sort(), entries.map((e) => e.id).sort());
    for (const [i, entry] of entries.entries()) {
      const read = await files.get(entry.id);
      assert.equal(await store.blob(read.hash).text(), texts[i]);
    }
    const sameHash = (entries[20] as { hash: string }).hash;
    assert.equal((await files.withHash(sameHash)).length, 5);
    const hashes = new Set<string>();
    for await (const hash of store.list?.() ?? []) hashes.add(hash);
    assert.equal(hashes.size, 21);

    if (recordsRoot) {
      for (const part of await walk(recordsRoot)) assert.equal(part, part.toLowerCase(), part);
    }
  });

  test(`${label}: names are case-sensitive and erase keeps a file that is still used`, async (t) => {
    const { store, recordsRoot } = await open(t);
    const files = openFiles(store);
    const lower = await files.put(bytes("lower"), { name: "Readme" });
    const upper = await files.put(bytes("upper"), { name: "README" });
    assert.deepEqual(
      (await files.byName("Readme")).map((e) => e.id),
      [lower.id],
    );
    assert.deepEqual(
      (await files.byName("README")).map((e) => e.id),
      [upper.id],
    );
    assert.equal(await files.latest("readme"), undefined);

    const a = await files.put(bytes("twice"), { name: "a.txt" });
    const b = await files.put(bytes("twice"), { name: "b.txt" });
    assert.deepEqual(await files.erase(a.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: false,
    });
    assert.equal(await store.has(a.hash), true);
    assert.deepEqual(await files.erase(b.id, { keepWrittenWithinMs: 0 }), {
      removed: true,
      fileDeleted: true,
    });
    assert.equal(await store.has(a.hash), false);
    assert.deepEqual(await files.erase(b.id), { removed: false, fileDeleted: false });

    if (recordsRoot) {
      for (const part of await walk(recordsRoot)) assert.equal(part, part.toLowerCase(), part);
    }
  });
}
