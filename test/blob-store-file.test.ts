import assert from "node:assert/strict";
import { sha256Hex as sha } from "../src/sha256.ts";
import { chmod, mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { assertFlatMemory, measureRoundTrip, SIZES } from "./helpers/memory.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

async function open(dir: string): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
}

async function fresh(): Promise<string> {
  const dir = await tempDir("blob-file-");
  dirs.push(dir);
  return dir;
}

const kindOf = (kind: string) => (e: unknown) => e instanceof StoreError && e.kind === kind;

describe("file blob store", () => {
  it("reads a byte range", async () => {
    const store = await open(await fresh());
    const bytes = enc("0123456789");
    const hash = await store.put(bytes);
    const read = async (range: { offset: number; length?: number }) =>
      new Response(await store.getRangeUnverified?.(hash, range)).text();
    assert.equal(await read({ offset: 2, length: 3 }), "234");
    assert.equal(await read({ offset: 7 }), "789");
    assert.equal(await read({ offset: 8, length: 50 }), "89");
    assert.equal(await read({ offset: 10, length: 2 }), "");
    assert.equal(await read({ offset: 99 }), "");
    const empty = await store.put(new Uint8Array(0));
    assert.equal(
      await new Response(await store.getRangeUnverified?.(empty, { offset: 0, length: 4 })).text(),
      "",
    );
    await assert.rejects(
      store.getRangeUnverified?.(sha(enc("absent")), { offset: 0, length: 1 }) as Promise<unknown>,
      kindOf("not_found"),
    );
  });

  it("round-trips put, get, has, list and remove", async () => {
    const store = await open(await fresh());
    const a = enc("alpha");
    const b = enc("beta");
    const ha = await store.put(a);
    const hb = await store.put(b);
    assert.equal(ha, sha(a));
    assert.deepEqual(await store.get(ha), a);
    assert.equal(await store.has(hb), true);
    const listed: string[] = [];
    for await (const h of store.list?.() ?? []) listed.push(h);
    assert.deepEqual(listed, [ha, hb].sort());
    assert.equal(await store.remove?.(ha), true);
    assert.equal(await store.remove?.(ha), false);
    assert.equal(await store.has(ha), false);
  });

  it("repairs a damaged blob when its bytes are stored again", async () => {
    const dir = await fresh();
    const store = await open(dir);
    const bytes = enc("whole");
    const hash = sha(bytes);
    const source = join(await fresh(), "source");
    await writeFile(source, bytes);
    const writes: (() => Promise<unknown>)[] = [
      () => store.put(bytes),
      () => store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
      () => store.putFile(source),
    ];
    for (const write of writes) {
      for (const damage of ["", "who", "WHOLE"]) {
        await mkdir(join(dir, "sha256"), { recursive: true });
        await writeFile(join(dir, "sha256", hash), damage);
        await assert.rejects(store.get(hash), kindOf("hash_mismatch"));
        await write();
        assert.deepEqual(await store.get(hash), bytes);
      }
    }
    assert.deepEqual(await readdir(join(dir, "sha256")), [hash]);
  });

  it("keeps an old blob from a sweep once it is stored again", async () => {
    const dir = await fresh();
    const store = await open(dir);
    const bytes = enc("reused");
    const hash = await store.put(bytes);
    const old = new Date(Date.now() - 7 * 86_400_000);
    const cutoff = Date.now() - 86_400_000;
    const writes = [
      () => store.put(bytes),
      () => store.putStream(hash, new Blob([bytes]).stream(), { size: bytes.length }),
    ];
    for (const write of writes) {
      await utimes(join(dir, "sha256", hash), old, old);
      await write();
      assert.deepEqual(await store.removeIf?.(hash, { notWrittenAfter: cutoff }), {
        status: "kept",
        reason: "newer",
      });
    }
    assert.deepEqual(await store.get(hash), bytes);
  });

  it("file stat gives size and write time", async () => {
    const store = await open(await fresh());
    assert.ok(store.listEntries);
    const bytes = enc("sized blob");
    const hash = await store.put(bytes);
    const found = await store.stat(hash);
    const { value: entry } = await store.listEntries()[Symbol.asyncIterator]().next();
    assert.equal(found.size, bytes.length);
    assert.equal(found.modifiedAt, entry?.identity.modifiedAt);
    await assert.rejects(store.stat(sha(enc("absent"))), kindOf("not_found"));
  });

  it("file listEntries carries the size", async () => {
    const store = await open(await fresh());
    assert.ok(store.listEntries);
    const bytes = enc("twelve bytes");
    const hash = await store.put(bytes);
    const { value: entry } = await store.listEntries()[Symbol.asyncIterator]().next();
    assert.equal(entry?.hash, hash);
    assert.equal(entry?.size, bytes.length);
  });

  it("lists file write identities and removes through an inclusive cutoff", async () => {
    const dir = await fresh();
    const store = await open(dir);
    assert.ok(store.listEntries && store.removeIf);
    const bytes = enc("observed");
    const hash = await store.put(bytes);
    const info = await stat(join(dir, "sha256", hash), { bigint: true });
    const modifiedAt = Number(info.mtimeMs);
    const { value: entry } = await store.listEntries()[Symbol.asyncIterator]().next();
    assert.equal(entry?.hash, hash);
    assert.equal(entry?.identity.modifiedAt, modifiedAt);
    assert.ok(entry?.identity.generation);
    assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: modifiedAt - 1 }), {
      status: "kept",
      reason: "newer",
    });
    assert.deepEqual(
      await store.removeIf(hash, { unchangedSince: { modifiedAt, generation: "different" } }),
      { status: "kept", reason: "changed" },
    );
    assert.deepEqual(await store.get(hash), bytes);
    assert.deepEqual(await store.removeIf(hash, { notWrittenAfter: modifiedAt }), {
      status: "removed",
    });
    assert.equal(await store.has(hash), false);
    assert.deepEqual(await store.removeIf(hash, { unchangedSince: entry.identity }), {
      status: "kept",
      reason: "missing",
    });
  });

  it("refuses invalid hashes and malformed or ambiguous remove conditions", async () => {
    const store = await open(await fresh());
    assert.ok(store.removeIf);
    const hash = await store.put(enc("guarded"));
    await assert.rejects(store.removeIf("../bad", { notWrittenAfter: 0 }), kindOf("invalid_input"));
    for (const guard of [
      { notWrittenAfter: NaN },
      { unchangedSince: { modifiedAt: Infinity } },
      { notWrittenAfter: Date.now(), unchangedSince: { modifiedAt: 0 } },
    ]) {
      await assert.rejects(store.removeIf(hash, guard), kindOf("invalid_input"));
    }
    assert.equal(await store.has(hash), true);
  });

  it("put is idempotent", async () => {
    const store = await open(await fresh());
    const h1 = await store.put(enc("same"));
    const h2 = await store.put(enc("same"));
    assert.equal(h1, h2);
    const listed: string[] = [];
    for await (const h of store.list?.() ?? []) listed.push(h);
    assert.deepEqual(listed, [h1]);
  });

  it("creates the store root on first put and lists nothing before", async () => {
    const parent = await fresh();
    const root = join(parent, "not", "yet");
    const store = await open(root);
    const before: string[] = [];
    for await (const h of store.list?.() ?? []) before.push(h);
    assert.deepEqual(before, []);
    await store.put(enc("x"));
    assert.equal((await stat(join(root, "sha256"))).isDirectory(), true);
  });

  it("get of an absent blob is not_found", async () => {
    const store = await open(await fresh());
    await assert.rejects(store.get(sha(enc("nope"))), kindOf("not_found"));
  });

  it("get of tampered bytes is hash_mismatch", async () => {
    const dir = await fresh();
    const hash = sha(enc("real"));
    await mkdir(join(dir, "sha256"), { recursive: true });
    await writeFile(join(dir, "sha256", hash), enc("fake"));
    const store = await open(dir);
    await assert.rejects(store.get(hash), kindOf("hash_mismatch"));
  });

  it("describes a local store", async () => {
    const store = await open(await fresh());
    const d = await store.describe();
    assert.equal(d.scheme, "file");
    assert.equal(d.auth, "local");
    assert.ok(d.identity.length > 0);
    assert.equal(d.operations.share.state, "unsupported");
    assert.deepEqual(d.operations.put, { state: "allowed", learnedBy: "probe" });
    assert.deepEqual(d.operations.get, { state: "allowed", learnedBy: "probe" });
  });

  const canTestPermissions = process.platform !== "win32" && process.getuid?.() !== 0;

  it("maps a refused read to forbidden and reports denied writes", {
    skip: !canTestPermissions,
  }, async () => {
    const dir = await fresh();
    const store = await open(dir);
    const hash = await store.put(enc("secret"));
    const file = join(dir, "sha256", hash);
    await chmod(file, 0o000);
    try {
      await assert.rejects(store.get(hash), kindOf("forbidden"));
    } finally {
      await chmod(file, 0o600);
    }
    // The refused get recorded get as denied; a get that succeeds records it allowed again.
    assert.deepEqual(await store.get(hash), enc("secret"));
    await chmod(dir, 0o500);
    await chmod(join(dir, "sha256"), 0o500);
    try {
      // The folder check now says put is refused, but the put that succeeded is what was learned.
      const before = await store.describe();
      assert.deepEqual(before.operations.put, { state: "allowed", learnedBy: "probe" });
      assert.deepEqual(before.operations.get, { state: "allowed", learnedBy: "probe" });
      await assert.rejects(store.put(enc("more")), kindOf("forbidden"));
      const after = await store.describe();
      assert.deepEqual(after.operations.put, { state: "denied", learnedBy: "probe" });
    } finally {
      await chmod(dir, 0o700);
      await chmod(join(dir, "sha256"), 0o700);
    }
  });

  it("a call that succeeds outweighs a folder check that denies it", {
    skip: !canTestPermissions,
  }, async () => {
    const dir = await fresh();
    const store = await open(dir);
    const hash = await store.put(enc("readable"));
    await chmod(join(dir, "sha256"), 0o311);
    try {
      assert.deepEqual(await store.get(hash), enc("readable"));
      assert.equal(await store.has(hash), true);
      const d = await store.describe();
      assert.deepEqual(d.operations.get, { state: "allowed", learnedBy: "probe" });
      assert.deepEqual(d.operations.has, { state: "allowed", learnedBy: "probe" });
    } finally {
      await chmod(join(dir, "sha256"), 0o700);
    }
  });

  it("probes the sha256 folder, not only the root", { skip: !canTestPermissions }, async () => {
    const dir = await fresh();
    const store = await open(dir);
    await mkdir(join(dir, "sha256"));
    await chmod(join(dir, "sha256"), 0o500);
    try {
      const d = await store.describe();
      assert.deepEqual(d.operations.put, { state: "denied", learnedBy: "probe" });
      assert.equal(d.operations.remove.state, "denied");
      await assert.rejects(store.put(enc("more")), kindOf("forbidden"));
    } finally {
      await chmod(join(dir, "sha256"), 0o700);
    }
  });

  it("a root that is a regular file: describe denies, put is unavailable", async () => {
    const dir = await fresh();
    const root = join(dir, "plain-file");
    await writeFile(root, "not a folder");
    const store = await open(root);
    const d = await store.describe();
    assert.equal(d.operations.put.state, "denied");
    assert.equal(d.operations.get.state, "denied");
    await assert.rejects(store.put(enc("more")), kindOf("unavailable"));
  });

  it("refuses a file URI that names no local folder as invalid_input", {
    skip: process.platform === "win32",
  }, async () => {
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter(fileAdapter);
    await assert.rejects(registry.open("file://server/share/x"), kindOf("invalid_input"));
  });

  it("memory stays flat as the object doubles", async () => {
    const dir = await fresh();
    const store = await open(join(dir, "store"));
    const peaks: number[] = [];
    for (const size of SIZES) {
      const { hash, peak } = await measureRoundTrip(store, size, dir);
      peaks.push(peak);
      assert.equal(await store.remove?.(hash), true);
    }
    assertFlatMemory(SIZES, peaks);
  });
});
