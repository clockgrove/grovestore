import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import fsp from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import { type BlobStore, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);

async function open(dir: string): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter(fileAdapter)
    .open(pathToFileURL(dir).href);
}

async function fresh(): Promise<string> {
  const dir = await tempDir("blob-busy-");
  dirs.push(dir);
  return dir;
}

const refused = (code: string) => () => {
  throw Object.assign(new Error("refused"), { code });
};

/** Another program holds `path` and shares only reads: opening it for writing and renaming over it are refused. */
function shareReadsOnly(t: TestContext, path: string, code: string) {
  const real = fsp.open;
  t.mock.method(fsp, "open", async (...args: Parameters<typeof real>) => {
    if (args[0] === path && args[1] === "r+") refused(code)();
    return real(...args);
  });
  return t.mock.method(fsp, "rename", refused(code));
}

const unavailableInUse = (e: unknown) =>
  e instanceof StoreError &&
  e.kind === "unavailable" &&
  (e.details as { inUse?: boolean } | undefined)?.inUse === true;

const state = async (store: BlobStore, op: "put" | "remove") =>
  (await store.describe()).operations[op].state;

const noPermissions =
  process.platform === "win32" || process.getuid?.() === 0
    ? "needs file permissions that are enforced (not Windows, not root)"
    : false;

describe("a blob in use on simulated Windows", () => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    it(`put of an intact blob held in use succeeds (${code})`, async (t) => {
      t.mock.property(process, "platform", "win32");
      const dir = await fresh();
      const store = await open(dir);
      const bytes = enc("intact");
      const hash = sha(bytes);
      await store.put(bytes);
      const path = join(dir, "sha256", hash);
      const rename = shareReadsOnly(t, path, code);
      assert.equal(await store.put(bytes), hash);
      assert.ok(rename.mock.callCount() > 0);
      assert.deepEqual(await readFile(path), Buffer.from(bytes));
      assert.notEqual(await state(store, "put"), "denied");
    });

    it(`put of a damaged blob held in use fails unavailable (${code})`, async (t) => {
      t.mock.property(process, "platform", "win32");
      const dir = await fresh();
      const store = await open(dir);
      const bytes = enc("whole");
      const hash = await store.put(bytes);
      const path = join(dir, "sha256", hash);
      await writeFile(path, enc("damaged"));
      shareReadsOnly(t, path, code);
      await assert.rejects(store.put(bytes), unavailableInUse);
      assert.notEqual(await state(store, "put"), "denied");
    });

    it(`remove of a blob held in use fails unavailable (${code})`, async (t) => {
      t.mock.property(process, "platform", "win32");
      const dir = await fresh();
      const store = await open(dir);
      const hash = await store.put(enc("held"));
      const unlink = t.mock.method(fsp, "unlink", refused(code));
      await assert.rejects(store.remove?.(hash) as Promise<boolean>, unavailableInUse);
      assert.equal(unlink.mock.callCount(), 4);
      assert.ok((await stat(join(dir, "sha256", hash))).isFile());
      assert.notEqual(await state(store, "remove"), "denied");
      await assert.rejects(
        store.removeIf?.(hash, { notWrittenAfter: Number.MAX_SAFE_INTEGER }) as Promise<unknown>,
        unavailableInUse,
      );
      assert.notEqual(await state(store, "remove"), "denied");
    });

    it(`remove succeeds after a short retry when the hold ends (${code})`, async (t) => {
      t.mock.property(process, "platform", "win32");
      const dir = await fresh();
      const store = await open(dir);
      const hash = await store.put(enc("brief"));
      const real = fsp.unlink;
      let calls = 0;
      t.mock.method(fsp, "unlink", async (...args: Parameters<typeof real>) => {
        if (++calls <= 2) throw Object.assign(new Error("refused"), { code });
        return real(...args);
      });
      assert.equal(await store.remove?.(hash), true);
      assert.equal(await store.has(hash), false);
      assert.equal(await state(store, "remove"), "allowed");
    });
  }
});

describe("a refusal without the Windows simulation", {
  skip: process.platform === "win32" ? "Windows treats a refusal as a blob in use" : false,
}, () => {
  for (const code of ["EPERM", "EACCES"]) {
    it(`put of a stored blob refused with ${code} is forbidden at once`, {
      skip: noPermissions,
    }, async (t) => {
      const dir = await fresh();
      const store = await open(dir);
      const bytes = enc("intact");
      const hash = await store.put(bytes);
      await chmod(join(dir, "sha256", hash), 0o444);
      const rename = t.mock.method(fsp, "rename", refused(code));
      await assert.rejects(
        store.put(bytes),
        (e) => e instanceof StoreError && e.kind === "forbidden",
      );
      assert.equal(rename.mock.callCount(), 1);
    });

    it(`remove refused with ${code} is forbidden at once, without retry`, async (t) => {
      const dir = await fresh();
      const store = await open(dir);
      const hash = await store.put(enc("kept"));
      const unlink = t.mock.method(fsp, "unlink", refused(code));
      await assert.rejects(
        store.remove?.(hash) as Promise<boolean>,
        (e) => e instanceof StoreError && e.kind === "forbidden",
      );
      assert.equal(unlink.mock.callCount(), 1);
      assert.ok((await stat(join(dir, "sha256", hash))).isFile());
    });
  }
});

describe("a folder without permission", () => {
  for (const windows of [false, true]) {
    const name = windows
      ? "is still forbidden with the platform simulated as Windows"
      : "is still forbidden";
    it(name, { skip: noPermissions }, async (t) => {
      if (windows) t.mock.property(process, "platform", "win32");
      const dir = await fresh();
      const store = await open(dir);
      const hash = await store.put(enc("locked"));
      const folder = join(dir, "sha256");
      await chmod(folder, 0o500);
      try {
        const forbidden = (e: unknown) => e instanceof StoreError && e.kind === "forbidden";
        await assert.rejects(store.remove?.(hash) as Promise<boolean>, forbidden);
        await assert.rejects(store.put(enc("new")), forbidden);
        assert.equal(await state(store, "put"), "denied");
        assert.equal(await state(store, "remove"), "denied");
      } finally {
        await chmod(folder, 0o700);
      }
    });
  }
});

const holderScript =
  "$f=[System.IO.File]::Open($env:BLOB,'Open','Read','Read'); [Console]::Out.WriteLine('held'); [Console]::In.ReadLine() | Out-Null; $f.Close()";

async function hold(path: string) {
  const child = spawn("powershell", ["-NoProfile", "-Command", holderScript], {
    env: { ...process.env, BLOB: path },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("holder did not start")), 30_000);
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("held")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", reject);
    child.once("exit", () => reject(new Error("holder exited early")));
  });
  return async () => {
    child.stdin.end("\n");
    await Promise.race([
      exited,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("holder did not exit")), 30_000),
      ),
    ]);
  };
}

describe("a blob held open by another program", {
  skip:
    process.platform !== "win32"
      ? "only Windows refuses to rename over or delete a file another program has open"
      : false,
}, () => {
  it("put of the held blob succeeds and describe does not deny put", async () => {
    const dir = await fresh();
    const store = await open(dir);
    const bytes = enc("held for put");
    const hash = await store.put(bytes);
    const release = await hold(join(dir, "sha256", hash));
    try {
      assert.equal(await store.put(bytes), hash);
      assert.notEqual(await state(store, "put"), "denied");
    } finally {
      await release();
    }
  });

  it("remove of the held blob fails unavailable, not forbidden, and succeeds after release", async () => {
    const dir = await fresh();
    const store = await open(dir);
    const hash = await store.put(enc("held for remove"));
    const release = await hold(join(dir, "sha256", hash));
    try {
      await assert.rejects(store.remove?.(hash) as Promise<boolean>, unavailableInUse);
      assert.notEqual(await state(store, "remove"), "denied");
    } finally {
      await release();
    }
    assert.equal(await store.remove?.(hash), true);
  });
});
