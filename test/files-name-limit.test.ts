import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, readdir, readFile, realpath, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createR2Adapter } from "../src/blob-store-r2.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { vercelBlobAdapter } from "../src/blob-store-vercel.ts";
import {
  type BlobStore,
  type CredentialAnswer,
  type CredentialSource,
  openBlobStore,
  openFiles,
  StoreError,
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
const byteLength = (text: string) => bytes(text).byteLength;
const sha256 = (content: Uint8Array) => createHash("sha256").update(content).digest("hex");
const source = (answer: CredentialAnswer): CredentialSource[] => [
  { name: "test", resolve: async () => answer },
];

/** The marker key `hashes/<64>/<9>/<26>/` that every entry writes before its name. */
const MARKER_OVERHEAD = 109;
const KEY_LIMIT = 1024;
const NAME_LIMIT = 900;
const LONG_PREFIX = "long/".repeat(40).slice(0, -1);

/** Lowercase letters and slashes, no part over 200 characters, exactly `length` long. */
function nameOfLength(length: number): string {
  const name = `${"a".repeat(199)}/${"b".repeat(199)}/`.repeat(length).slice(0, length);
  return name.endsWith("/") ? `${name.slice(0, -1)}c` : name;
}

/** A name `length` long whose last part is `last` characters of "z". */
function nameEndingIn(length: number, last: number): string {
  return `${nameOfLength(length - last - 1)}/${"z".repeat(last)}`;
}

async function assertRefusedBefore(store: BlobStore, name: string, limit: number) {
  const content = bytes(`content refused for ${name.length}`);
  await assert.rejects(
    openFiles(store).put(content, { name }),
    (error: unknown) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "invalid_input");
      assert.equal(error.details?.reason, "too_long");
      assert.equal(error.details?.maxLength, limit);
      assert.ok(error.message.includes(String(limit)), error.message);
      return true;
    },
    `name of ${name.length} characters`,
  );
  assert.equal(await store.has(sha256(content)), false);
}

async function assertRoundtrip(store: BlobStore, name: string) {
  const files = openFiles(store);
  const content = bytes(`content stored under a name of ${name.length}`);
  const hash = sha256(content);
  const entry = await files.put(content, { name });
  assert.equal((await files.get(entry.id)).name, name);
  assert.equal((await files.latest(name))?.id, entry.id);
  assert.deepEqual(
    (await all(files.byName(name))).map((e) => e.id),
    [entry.id],
  );
  assert.deepEqual(
    (await all(files.find({ prefix: name }))).map((e) => e.id),
    [entry.id],
  );
  assert.deepEqual(
    (await all(files.find({ pattern: `${name.split("/")[0]}/**` }))).map((e) => e.id),
    [entry.id],
  );
  assert.deepEqual(
    (await all(files.withHash(hash))).map((ref) => ref.id),
    [entry.id],
  );
  assert.equal(await files.remove(entry.id), true);
  assert.equal(await files.latest(name), undefined);

  const second = bytes(`second content under a name of ${name.length}`);
  const again = await files.put(second, { name });
  const later = Date.now() + 2 * 86_400_000;
  const realNow = Date.now;
  Date.now = () => later;
  try {
    assert.deepEqual(await files.erase(again.id), { removed: true, fileDeleted: true });
  } finally {
    Date.now = realNow;
  }
  assert.equal(await store.has(sha256(second)), false);
}

async function assertLimit(store: BlobStore, limit: number) {
  await assertRefusedBefore(store, nameOfLength(limit + 1), limit);
  await assertRoundtrip(store, nameOfLength(limit));
}

const prefixes = [
  ["short prefix", "pre", NAME_LIMIT],
  [
    "long prefix",
    LONG_PREFIX,
    KEY_LIMIT - MARKER_OVERHEAD - byteLength(`${LONG_PREFIX}/metadata/`),
  ],
] as const;

for (const [label, prefix, limit] of prefixes) {
  test(`s3: a name at the limit works and one over is refused, ${label}`, async () => {
    const store = await openBlobStore(`s3://bucket/${prefix}`, {
      adapters: [createS3Adapter({ requestHandler: createS3Stub("aws") })],
      credentialSources: source({
        kind: "key",
        id: "AKIASTUBKEYID0123456",
        secret: "stub/Secret+Key/ThatMustNeverAppear0123456789",
      }),
    });
    await assertLimit(store, limit);
  });

  test(`az: a name at the limit works and one over is refused, ${label}`, async (t) => {
    const stub = await azStub(t);
    const store = await openBlobStore(`az://account/container/${prefix}`, {
      adapters: [createAzAdapter(stub.transport)],
      credentialSources: source({
        kind: "accountKey",
        accountKey: Buffer.alloc(32, 42).toString("base64"),
        identity: "alice",
      }),
    });
    await assertLimit(store, limit);
  });

  test(`gs: a name at the limit works and one over is refused, ${label}`, async (t) => {
    const { adapter } = await gsStub(t, prefix);
    const store = await openBlobStore(`gs://my-bucket/${prefix}`, {
      adapters: [adapter],
      credentialSources: source({
        kind: "serviceAccount",
        projectId: "gs-tests",
        clientEmail: "test@example.invalid",
        privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ format: "pem", type: "pkcs8" })
          .toString(),
      }),
    });
    await assertLimit(store, limit);
  });

  test(`r2: a name at the limit works and one over is refused, ${label}`, async (t) => {
    const store = await openBlobStore(`r2://label/${prefix}`, {
      adapters: [createR2Adapter(await r2Binding(t))],
    });
    await assertLimit(store, limit);
  });

  test(`vercel-blob: a name at the limit works and one over is refused, ${label}`, async (t) => {
    const stub = await vercelStub(t, { prefix });
    const store = await openBlobStore(`vercel-blob://abc123/${prefix}`, {
      adapters: [vercelBlobAdapter],
      credentialSources: source({ kind: "bearer", token: stub.token }),
    });
    await assertLimit(store, 950 - MARKER_OVERHEAD - byteLength(`${prefix}/metadata/`));
  });
}

test("a name past 900 is refused with the store's own limit on a long prefix", async (t: TestContext) => {
  const stub = await azStub(t);
  const store = await openBlobStore(`az://account/container/${LONG_PREFIX}`, {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: source({
      kind: "accountKey",
      accountKey: Buffer.alloc(32, 42).toString("base64"),
      identity: "alice",
    }),
  });
  const limit = KEY_LIMIT - MARKER_OVERHEAD - byteLength(`${LONG_PREFIX}/metadata/`);
  assert.ok(limit < NAME_LIMIT);
  await assertRefusedBefore(store, nameOfLength(NAME_LIMIT + 50), limit);
});

async function snapshot(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      out.push(`${path.slice(base.length)}/`, ...(await snapshot(path, base)));
    else out.push(`${path.slice(base.length)} ${(await readFile(path)).toString("base64")}`);
  }
  return out.sort();
}

test("file: a path the platform cannot hold is refused and leaves nothing behind", {
  skip: process.platform === "win32",
}, async (t) => {
  const pathLimit = process.platform === "darwin" ? 1023 : 4095;
  const top = await realpath(await tempDir("files-name-limit"));
  t.after(() => cleanup(top));
  const wanted = 500;
  const metadataBytes = pathLimit - 7 - MARKER_OVERHEAD - wanted;
  let root = top;
  while (byteLength(resolve(root, "metadata")) < metadataBytes) {
    const room = metadataBytes - byteLength(resolve(root, "metadata")) - 1;
    root = join(root, "d".repeat(Math.max(1, Math.min(200, room))));
  }
  await mkdir(root, { recursive: true });
  // The marker's path, `<folder>/metadata/hashes/ab/cd/…`, is the platform's longest at this limit.
  const limit = pathLimit - byteLength(resolve(root, "metadata")) - 7 - MARKER_OVERHEAD;
  assert.ok(limit >= 300 && limit <= 800, String(limit));
  // A record is first written as `.<uuid>.tmp` (41) beside the name's last part.
  const shortLast = 1;
  const shortLimit = limit - (41 - shortLast);

  const store = await openBlobStore(pathToFileURL(root).href, { adapters: [fileAdapter] });
  const before = await snapshot(root);
  await assertRefusedBefore(store, nameEndingIn(limit + 1, 199), limit);
  // Past the limit by 100, the marker's path would be longer than the platform's longest path.
  await assertRefusedBefore(store, nameEndingIn(limit + 100, 199), limit);
  // A short last part leaves the temporary file's path too long.
  await assertRefusedBefore(store, nameEndingIn(shortLimit + 1, shortLast), shortLimit);
  assert.deepEqual(await snapshot(root), before);
  await assertRoundtrip(store, nameEndingIn(limit, 199));
  await assertRoundtrip(store, nameEndingIn(limit, 41));
  await assertRoundtrip(store, nameEndingIn(shortLimit, shortLast));
});

test("file: a folder reached through a link keeps every name it accepts", {
  skip: process.platform === "win32",
}, async (t) => {
  const top = await realpath(await tempDir("files-name-link"));
  t.after(() => cleanup(top));
  // The real folder is 420 bytes longer than the link, which only macOS counts.
  const real = join(top, "r".repeat(209), "r".repeat(209));
  await mkdir(real, { recursive: true });
  const link = join(top, "l");
  await symlink(real, link);
  const root = join(link, "not-made-yet");
  const counted = process.platform === "darwin" ? join(real, "not-made-yet") : root;
  const pathLimit = process.platform === "darwin" ? 1023 : 4095;
  const room = pathLimit - byteLength(join(counted, "metadata")) - 7 - MARKER_OVERHEAD;
  const limit = Math.min(NAME_LIMIT, room);
  const store = await openBlobStore(pathToFileURL(root).href, { adapters: [fileAdapter] });
  await assertRefusedBefore(store, nameEndingIn(limit + 1, 199), limit);
  await assertRoundtrip(store, nameEndingIn(limit, 199));
});
