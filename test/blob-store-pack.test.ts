import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { packTarball, tarEntry, tarFiles } from "./helpers/pack.ts";

/** Packs the package and returns its tarball's regular files by name; a link or any other entry
 * type fails the read, so no packed path escapes the checks below. */
async function packedEntries(dir: string): Promise<Map<string, Buffer>> {
  return new Map(tarFiles(await packTarball(dir)).map(({ name, body }) => [name, body]));
}

test("the tarball reader refuses a hard link or symlink entry rather than dropping it", () => {
  for (const type of ["1", "2"]) {
    const tgz = gzipSync(
      Buffer.concat([
        tarEntry("package/build/addon.node", type, Buffer.alloc(0)),
        Buffer.alloc(1024),
      ]),
    );
    assert.throws(() => tarFiles(tgz), new RegExp(`addon\\.node has type ${type}`));
  }
});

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
