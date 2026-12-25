import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createR2Adapter } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { vercelBlobAdapter } from "../src/blob-store-vercel.ts";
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
import { r2Binding } from "./helpers/r2-binding.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";
import { vercelStub } from "./helpers/vercel-stub.ts";

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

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
  [
    "vercel-blob",
    async (t) => {
      const stub = await vercelStub(t);
      return {
        store: await openBlobStore("vercel-blob://abc123/media", {
          adapters: [vercelBlobAdapter],
          credentialSources: source({ kind: "bearer", token: stub.token }),
        }),
      };
    },
  ],
  [
    "r2",
    async (t) => ({
      store: await openBlobStore("r2://label/pre", {
        adapters: [createR2Adapter(await r2Binding(t))],
      }),
    }),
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

    const listed = await all(files.byName(name));
    assert.equal(new Set(listed.map((e) => e.id)).size, 25);
    assert.deepEqual(listed.map((e) => e.id).sort(), entries.map((e) => e.id).sort());
    for (const [i, entry] of entries.entries()) {
      const read = await files.get(entry.id);
      assert.equal(await store.blob(read.hash).text(), texts[i]);
    }
    const sameHash = (entries[20] as { hash: string }).hash;
    assert.equal((await all(files.withHash(sameHash))).length, 5);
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
      (await all(files.byName("Readme"))).map((e) => e.id),
      [lower.id],
    );
    assert.deepEqual(
      (await all(files.byName("README"))).map((e) => e.id),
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

test("s3: a name whose keys would pass 1024 bytes with the store's prefix is refused before the blob is stored", async (t) => {
  const open = backends.find(([label]) => label === "s3")?.[1];
  assert.ok(open);
  const { store } = await open(t);
  const files = openFiles(store);
  // s3://bucket/pre/fix keeps records under "pre/fix/metadata/" (17 bytes); a marker key is 109 bytes plus the name.
  const longest = `${"a/".repeat(449)}a`; // 899 characters: 17 + 109 + 899 = 1025
  const content = bytes("too long for s3");
  await assert.rejects(
    files.put(content, { name: longest }),
    (error: { kind?: string; details?: { reason?: string } }) => error.kind === "invalid_input",
  );
  const { createHash } = await import("node:crypto");
  assert.equal(await store.has(createHash("sha256").update(content).digest("hex")), false);
  const fits = `${"a/".repeat(448)}a`; // 897 characters: 1023 bytes
  const entry = await files.put(content, { name: fits });
  assert.equal((await files.get(entry.id)).name, fits);
});

test("file: markers fan out by hash so a listing page reads no folder that grows with the store", async (t) => {
  const open = backends.find(([label]) => label === "file")?.[1];
  assert.ok(open);
  const { store, recordsRoot } = await open(t);
  assert.ok(recordsRoot);
  const files = openFiles(store);
  const entries = await Promise.all(
    Array.from({ length: 60 }, (_, i) => files.put(bytes(`file ${i}`), { name: "n" })),
  );
  const top = await readdir(join(recordsRoot, "hashes"));
  assert.ok(top.length > 0 && top.every((name) => /^[0-9a-f]{2}$/.test(name)), top.join());
  const records = recordsOf(store);
  assert.ok(records);
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await records.list("hashes/", { limit: 7, ...(cursor ? { cursor } : {}) });
    keys.push(...page.keys);
    cursor = page.cursor;
  } while (cursor);
  assert.equal(keys.length, 60);
  assert.deepEqual(keys, [...keys].sort());
  assert.deepEqual(
    new Set(keys.map((key) => key.split("/")[1])),
    new Set(entries.map((entry) => entry.hash)),
  );
  const middle = keys[30] as string;
  const after = await records.list("hashes/", { after: middle, limit: 1000 });
  assert.deepEqual(after.keys, keys.slice(31));
  const hash = (entries[0] as { hash: string }).hash;
  assert.equal((await all(files.withHash(hash))).length, 1);
  const findings = [];
  for await (const finding of files.sweep()) findings.push(finding);
  assert.deepEqual(findings, []);
});
