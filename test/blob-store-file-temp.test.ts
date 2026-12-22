import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, readdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openFileRoot, STALE_TEMP_MS } from "../src/blob-store-file.ts";
import { type BlobStore, StoreRegistry } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
const children: ChildProcess[] = [];
after(async () => {
  for (const child of children) child.kill("SIGKILL");
  await cleanup(...dirs);
});

const enc = (text: string) => new TextEncoder().encode(text);
const helper = fileURLToPath(new URL("./helpers/temp-writer.ts", import.meta.url));
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const HOUR = 60 * 60 * 1000;

async function fresh(): Promise<string> {
  const dir = await tempDir("blob-file-temp-");
  dirs.push(dir);
  return dir;
}

function open(root: string, staleTempMs: number): Promise<BlobStore> {
  return new StoreRegistry({ builtIns: false })
    .registerAdapter({ scheme: "file", open: () => openFileRoot(root, { staleTempMs }) })
    .open(pathToFileURL(root).href);
}

const names = (root: string) => readdir(join(root, "sha256")).then((all) => all.sort());
const temps = async (root: string) => (await names(root)).filter((n) => n.endsWith(".tmp"));

async function startWriter(root: string, staleTempMs: number) {
  const child = spawn(process.execPath, [helper, root, String(staleTempMs)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  await new Promise<void>((done, fail) => {
    child.stdout.once("data", (data) =>
      String(data) === "started\n" ? done() : fail(new Error(`unexpected output ${data}`)),
    );
    child.once("exit", () => fail(new Error("writer exited before it started")));
  });
  return {
    child,
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

const ago = (ms: number) => new Date(Date.now() - ms);

describe("file blob store temporary files", () => {
  it("removes the leavings of a killed write once they are older than STALE_TEMP_MS", async () => {
    assert.equal(STALE_TEMP_MS, HOUR);
    const root = await fresh();
    const writer = await startWriter(root, STALE_TEMP_MS);
    const [temp] = await temps(root);
    assert.match(temp as string, /^\.[0-9a-f]{64}\.[0-9a-f-]{36}\.tmp$/);
    await writer.kill();
    assert.deepEqual(await temps(root), [temp]);

    const early = await (await open(root, STALE_TEMP_MS)).put(enc("early"));
    assert.deepEqual(await names(root), [temp, early].sort());

    await utimes(join(root, "sha256", temp as string), ago(2 * HOUR), ago(2 * HOUR));
    const later = await (await open(root, STALE_TEMP_MS)).put(enc("later"));
    assert.deepEqual(await names(root), [early, later].sort());
  });

  it("never removes the file of a slow upload still running in another process", async () => {
    const root = await fresh();
    const age = 1200;
    const writer = await startWriter(root, age);
    const [temp] = await temps(root);
    const blobs: string[] = [];
    for (let i = 0; i < 15; i++) {
      blobs.push(await (await open(root, age)).put(enc(`other ${i}`)));
      assert.deepEqual(await temps(root), [temp]);
      assert.equal(writer.child.exitCode, null);
      assert.equal(writer.child.signalCode, null);
      await wait(200);
    }
    await writer.kill();
    await wait(age + 400);
    blobs.push(await (await open(root, age)).put(enc("after the kill")));
    assert.deepEqual(await names(root), blobs.sort());
  });

  it("touches only the names the store itself makes", async () => {
    const root = await fresh();
    const outside = await fresh();
    const dir = join(root, "sha256");
    await mkdir(dir, { recursive: true });
    const hash = sha256Hex(enc("subject"));
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const keep = [
      `.${hash}.not-a-uuid.tmp`,
      `.${hash.toUpperCase()}.${uuid}.tmp`,
      `${hash}.${uuid}.tmp`,
      `.${hash}.${uuid}.tmp.bak`,
      "other.tmp",
      `.${hash.slice(1)}.${uuid}.tmp`,
    ];
    const old = ago(2 * HOUR);
    for (const name of keep) {
      await writeFile(join(dir, name), "x");
      await utimes(join(dir, name), old, old);
    }
    const folder = `.${hash}.${uuid.replace("4000", "4001")}.tmp`;
    await mkdir(join(dir, folder));
    await utimes(join(dir, folder), old, old);
    keep.push(folder);
    const target = join(outside, "target");
    if (process.platform !== "win32") {
      const link = `.${hash}.${uuid.replace("4000", "4002")}.tmp`;
      await writeFile(target, "precious");
      await utimes(target, old, old);
      await symlink(target, join(dir, link));
      keep.push(link);
    }
    const stale = `.${hash}.${uuid.replace("4000", "4003")}.tmp`;
    await writeFile(join(dir, stale), "x");
    await utimes(join(dir, stale), old, old);

    const put = await (await open(root, STALE_TEMP_MS)).put(enc("trigger"));
    assert.deepEqual(await names(root), [...keep, put].sort());
    if (process.platform !== "win32") assert.equal((await stat(target)).size, 8);
  });
});
