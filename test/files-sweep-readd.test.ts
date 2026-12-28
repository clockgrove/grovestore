import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, openFiles, serveStore, syncStores, type FileEntry } from "../src/index.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const content = "a file worth keeping\n".repeat(256);
const name = "again.txt";
const day = 86_400_000;

async function setup(t: TestContext, scheme: string) {
  const dir = scheme === "file" ? await tempDir("readd") : undefined;
  if (dir) t.after(() => cleanup(dir));
  const store = await openBlobStore(dir ? pathToFileURL(dir).href : "memory:");
  const files = openFiles(store);

  async function removed(compress = false) {
    const old = new Date(Date.now() - 2 * day);
    t.mock.timers.enable({ apis: ["Date"], now: old.getTime() });
    try {
      const entry = await files.put(content, { name, compress });
      await files.remove(entry.id);
      if (dir) await utimes(join(dir, "sha256", entry.hash), old, old);
      return entry;
    } finally {
      t.mock.timers.reset();
    }
  }

  async function sweep(old: FileEntry, add?: () => Promise<FileEntry>) {
    let added: FileEntry | undefined;
    // keep runs after the sweep has passed the markers and just before removeIf.
    const findings = [];
    for await (const finding of files.sweep({
      delete: true,
      async keep(hash) {
        assert.equal(hash, old.hash);
        added = await add?.();
        return false;
      },
    }))
      findings.push(finding);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.kind, "unused");
    if (add) {
      assert.ok(added);
      assert.equal(added.hash, old.hash);
      assert.equal(await new Response(await files.read(added.id)).text(), content);
    }
    assert.equal(findings[0]?.deleted, !add);
    assert.equal(await store.has(old.hash), !!add);
  }

  const handler = serveStore(files, {
    authorize: () => true,
    reuseStored: true,
    uploadSecret: "s".repeat(32),
  });
  async function post(action: string, body: unknown, status = 201) {
    const response = await handler(
      new Request(`https://store.test/${name}?${action}`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );
    assert.equal(response.status, status);
    return response.json();
  }
  return { dir, store, files, removed, sweep, post };
}

for (const scheme of ["memory", "file"]) {
  it(`reuseStored during a deleting sweep on ${scheme}`, async (t) => {
    const { removed, sweep, post } = await setup(t, scheme);
    const old = await removed();
    await sweep(
      old,
      () => post("stored", { hash: old.hash, size: old.size }) as Promise<FileEntry>,
    );
  });

  it(`reuseStored publishes nothing if deletion wins on ${scheme}`, async (t) => {
    const { store, files, removed, sweep, post } = await setup(t, scheme);
    const old = await removed();
    const stat = store.stat.bind(store);
    store.stat = async (hash, options) => {
      const result = await stat(hash, options);
      await sweep(old);
      return result;
    };
    await post("stored", { hash: old.hash, size: old.size }, 404);
    assert.equal(await files.latest(name), undefined);
    for await (const ref of files.withHash(old.hash)) assert.fail(ref.id);
  });

  it(`syncStores during a deleting sweep on ${scheme}`, async (t) => {
    const { store, files, removed, sweep } = await setup(t, scheme);
    const source = await openBlobStore("memory:");
    const entry = await openFiles(source).put(content, { name });
    await sweep(await removed(), async () => {
      const { plan } = await syncStores(source, store);
      assert.deepEqual(plan.copyFiles, []);
      return files.get(entry.id);
    });
  });

  it(`syncStores restores a blob swept after planning on ${scheme}`, async (t) => {
    const { store, files, removed, sweep } = await setup(t, scheme);
    const source = await openBlobStore("memory:");
    const entry = await openFiles(source).put(content, { name });
    const old = await removed();
    const has = store.has.bind(store);
    store.has = async (hash, options) => {
      const held = await has(hash, options);
      store.has = has;
      await sweep(old);
      return held;
    };
    const { plan } = await syncStores(source, store);
    assert.deepEqual(plan.copyFiles, []);
    assert.equal(await new Response(await files.read(entry.id)).text(), content);
  });

  it(`gzip during a deleting sweep on ${scheme}`, async (t) => {
    const { files, removed, sweep } = await setup(t, scheme);
    const old = await removed(true);
    assert.equal(old.encoding, "gzip");
    await sweep(old, () => files.put(content, { name, compress: true }));
  });

  it(`ordinary put during a deleting sweep on ${scheme}`, async (t) => {
    const { files, removed, sweep } = await setup(t, scheme);
    await sweep(await removed(), () => files.put(content, { name }));
  });

  it(`direct upload completion during a deleting sweep on ${scheme}`, async (t) => {
    const { store, removed, sweep, post } = await setup(t, scheme);
    store.uploadLink = async (_hash, { expiresInS }) => ({
      url: "https://store.test/upload",
      method: "PUT",
      headers: {},
      expiresAt: new Date(Date.now() + expiresInS * 1000),
      expiresInS,
    });
    const hash = createHash("sha256").update(content).digest("hex");
    const { token } = (await post("upload", { hash, size: content.length }, 200)) as {
      token: string;
    };
    await sweep(await removed(), async () => {
      await store.put(content);
      return post("complete", { token }) as Promise<FileEntry>;
    });
  });

  it(`a deleting sweep removes an unused blob on ${scheme}`, async (t) => {
    const { removed, sweep } = await setup(t, scheme);
    await sweep(await removed());
  });
}

it("reuseStored renews a read-only file during deletion", async (t) => {
  const { dir, removed, sweep, post } = await setup(t, "file");
  assert.ok(dir);
  const old = await removed();
  await chmod(join(dir, "sha256", old.hash), 0o444);
  await sweep(old, () => post("stored", { hash: old.hash, size: old.size }) as Promise<FileEntry>);
});

it("syncStores repairs damaged held bytes on disk", async (t) => {
  const { dir, store, files, removed } = await setup(t, "file");
  assert.ok(dir);
  const old = await removed();
  await writeFile(join(dir, "sha256", old.hash), new Uint8Array(old.size));
  const source = await openBlobStore("memory:");
  const entry = await openFiles(source).put(content, { name });
  await syncStores(source, store);
  assert.equal(await new Response(await files.read(entry.id)).text(), content);
});
