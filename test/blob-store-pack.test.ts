import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const run = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, "..");

/** Packs the package and returns its tarball's regular-file entries by name. Names are the ustar
 * prefix plus name, unless a pax `path` or GNU long name (`L`) record gives the full path. */
async function packedEntries(dir: string): Promise<Map<string, Buffer>> {
  const packs = join(dir, "packs");
  await mkdir(packs);
  const self = process.env.npm_execpath;
  const pnpm = self && basename(self).startsWith("pnpm") ? self : "pnpm";
  const [cmd, pre] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
  await run(cmd, [...pre, "pack", "--pack-destination", packs], {
    cwd: repoRoot,
    timeout: 120_000,
  });
  const tarball = (await readdir(packs)).find((name) => name.endsWith(".tgz"));
  assert.ok(tarball, "pnpm pack wrote no tarball");
  const tar = gunzipSync(await readFile(join(packs, tarball)));
  const entries = new Map<string, Buffer>();
  let longName: string | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (from: number, to: number) =>
      header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 136).trim() || "0", 8);
    const type = field(156, 157);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") longName = body.toString("utf8").replace(/\0.*$/s, "");
    else if (type === "x")
      longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString("utf8"))?.[1];
    else if (type === "0" || type === "") {
      const prefix = field(345, 500);
      entries.set(longName ?? (prefix ? `${prefix}/` : "") + field(0, 100), Buffer.from(body));
      longName = undefined;
    }
  }
  return entries;
}

test("the packed package has no runtime dependency, install script or native build", async () => {
  const dir = await tempDir("blob-pack");
  try {
    const entries = await packedEntries(dir);
    const manifest = JSON.parse(entries.get("package/package.json")?.toString("utf8") ?? "") as {
      scripts?: Record<string, string>;
      gypfile?: unknown;
    };

    const dependencyKeys = [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
      "bundledDependencies",
    ];
    assert.deepEqual(
      dependencyKeys.filter((key) => key in manifest),
      [],
    );
    assert.deepEqual(
      ["preinstall", "install", "postinstall"].filter((key) => key in (manifest.scripts ?? {})),
      [],
    );
    assert.equal("gypfile" in manifest, false);

    const names = [...entries.keys()];
    assert.deepEqual(
      names.filter((name) => name.endsWith("binding.gyp") || name.endsWith(".node")),
      [],
    );
    const fixed = ["package/LICENSE", "package/README.md", "package/package.json"];
    assert.deepEqual(names.filter((name) => !name.startsWith("package/dist/")).sort(), fixed);
    assert.ok(names.includes("package/dist/index.js"));
    assert.ok(names.includes("package/dist/index.d.ts"));
  } finally {
    await cleanup(dir);
  }
});
