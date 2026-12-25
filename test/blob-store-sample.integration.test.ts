import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { packTarball, tarEntry, tarFiles } from "./helpers/pack.ts";

const run = promisify(execFile);
const sample = resolve(import.meta.dirname, "../examples/blob-store");
const repoRoot = resolve(import.meta.dirname, "..");

/** Unpacks a gzipped tarball's regular files into `target`, dropping the leading `package/`;
 * `tarFiles` refuses any entry that is not a file or a directory. */
async function unpack(tgz: Buffer, target: string): Promise<void> {
  for (const { name, body } of tarFiles(tgz)) {
    const path = join(target, name.replace(/^package\//, ""));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
}

/** Installs the package as `pnpm pack` publishes it: a real copy under `node_modules`, not a link
 * to the checkout. Its dependencies are linked from the checkout's install, as an install puts them
 * beside it. */
async function installPacked(dir: string): Promise<void> {
  const target = join(dir, "node_modules", "@clockgrove", "grovestore");
  await unpack(await packTarball(dir), target);
  const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const link = join(dir, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(join(repoRoot, "node_modules", name), link, "junction");
  }
}

test("the sample app stores and reads media by hash through the packed package", async () => {
  const dir = await tempDir("blob-sample");
  try {
    await copyFile(join(sample, "package.json"), join(dir, "package.json"));
    await copyFile(join(sample, "app.ts"), join(dir, "app.ts"));
    await installPacked(dir);

    const input = Buffer.from("media bytes for the sample\n");
    const inputPath = join(dir, "input.bin");
    await writeFile(inputPath, input);
    const hash = sha256Hex(input);

    const { stdout } = await run(process.execPath, ["app.ts", join(dir, "store"), inputPath], {
      cwd: dir,
      timeout: 60_000,
    });
    const lines = stdout.trim().split("\n");
    assert.equal(lines[0], `stored ${hash}`);
    assert.ok(lines.includes("has true"));
    assert.ok(lines.includes(`read ${input.length} bytes, same`));
    assert.ok(lines.includes("auth local"));
    assert.ok(lines.includes("put allowed probe"));
    assert.ok(lines.some((l) => l.startsWith("refused unknown_scheme: ")));

    assert.deepEqual(await readFile(join(dir, "store", "sha256", hash)), input);
  } finally {
    await cleanup(dir);
  }
});

test("the sample app imports only the package and node builtins", async () => {
  const source = await readFile(join(sample, "app.ts"), "utf8");
  const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
    (m) => m[1] as string,
  );
  assert.ok(specifiers.includes("@clockgrove/grovestore"));
  for (const s of specifiers) assert.ok(s === "@clockgrove/grovestore" || s.startsWith("node:"), s);
});

test("unpack writes a pax or GNU long path in full and refuses an unknown entry type", async () => {
  const dir = await tempDir("blob-unpack");
  try {
    const deep = `package/${"d".repeat(120)}/${"e".repeat(120)}`;
    const paxRecord = (value: string) => {
      const text = ` path=${value}\n`;
      let length = text.length;
      while (`${length}${text}`.length !== length) length = `${length}${text}`.length;
      return Buffer.from(`${length}${text}`);
    };
    const tgz = gzipSync(
      Buffer.concat([
        tarEntry("PaxHeader", "x", paxRecord(`${deep}/pax.txt`)),
        tarEntry("truncated-pax", "0", Buffer.from("pax")),
        tarEntry("././@LongLink", "L", Buffer.from(`${deep}/gnu.txt\0`)),
        tarEntry("truncated-gnu", "0", Buffer.from("gnu")),
        Buffer.alloc(1024),
      ]),
    );
    await unpack(tgz, join(dir, "out"));
    const inner = join(dir, "out", "d".repeat(120), "e".repeat(120));
    assert.equal(await readFile(join(inner, "pax.txt"), "utf8"), "pax");
    assert.equal(await readFile(join(inner, "gnu.txt"), "utf8"), "gnu");
    assert.deepEqual((await readdir(join(dir, "out"))).sort(), ["d".repeat(120)]);

    const link = gzipSync(
      Buffer.concat([tarEntry("package/l", "2", Buffer.alloc(0)), Buffer.alloc(1024)]),
    );
    await assert.rejects(unpack(link, join(dir, "link")), /type 2/);
  } finally {
    await cleanup(dir);
  }
});
