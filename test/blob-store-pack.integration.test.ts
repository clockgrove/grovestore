import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { isReleaseVersion, verifyTarball } from "../scripts/verify-tarball.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { packTarball, tarEntry, tarFiles } from "./helpers/pack.ts";
import { sdkPeers } from "./helpers/sdk.ts";

const run = promisify(execFile);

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

test("the packed package has only optional vendor peers with caret ranges, no runtime dependency, install script or native build", async () => {
  const dir = await tempDir("blob-pack");
  try {
    const entries = await packedEntries(dir);
    const manifest = JSON.parse(entries.get("package/package.json")?.toString("utf8") ?? "") as {
      exports?: Record<string, unknown>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      scripts?: Record<string, string>;
      gypfile?: unknown;
    };

    const dependencyKeys = ["dependencies", "optionalDependencies", "bundledDependencies"];
    assert.deepEqual(
      dependencyKeys.filter((key) => key in manifest),
      [],
    );
    assert.deepEqual(sdkPeers, {
      "@aws-sdk/client-s3": "^3.1194.0",
      "@aws-sdk/credential-provider-ini": "^3.974.2",
      "@aws-sdk/credential-provider-node": "^3.973.2",
      "@aws-sdk/lib-storage": "^3.1194.0",
      "@aws-sdk/s3-request-presigner": "^3.1194.0",
      "@azure/identity": "^4.14.1",
      "@azure/storage-blob": "^12.34.0",
      "google-auth-library": "^11.4.1",
      "@google-cloud/storage": "^9.1.0",
      "@vercel/blob": "^3.0.1",
      ai: "^7.1.16",
      "@openai/agents": "^0.24.0",
      "@anthropic-ai/claude-agent-sdk": "^0.3.353",
      "@modelcontextprotocol/sdk": "^1.32.3",
      zod: "^4.6.7",
      react: "^19.3.1",
      vue: "^3.5.48",
      svelte: "^5.63.0",
    });
    assert.deepEqual(manifest.peerDependencies, sdkPeers);
    assert.deepEqual(
      manifest.peerDependenciesMeta,
      Object.fromEntries(Object.keys(sdkPeers).map((name) => [name, { optional: true }])),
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
    const skills = (await readdir("skills", { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => `package/${join(entry.parentPath, entry.name).replaceAll("\\", "/")}`);
    assert.deepEqual(
      names.filter((name) => !name.startsWith("package/dist/")).sort(),
      ["package/LICENSE", "package/README.md", "package/package.json", ...skills].sort(),
    );
    assert.ok(names.includes("package/dist/index.js"));
    assert.ok(names.includes("package/dist/index.d.ts"));
    const agentEntries = ["./ai-sdk", "./openai-agents", "./claude-agent-sdk"];
    for (const entry of agentEntries) {
      const target = manifest.exports?.[entry] as { types: string; default: string } | undefined;
      assert.ok(target, `${entry} is not exported`);
      for (const path of [target.types, target.default])
        assert.ok(names.includes(`package/${path.replace(/^\.\//, "")}`), `${path} is not packed`);
    }
  } finally {
    await cleanup(dir);
  }
});

/** Every package directory name under `root`, however deep node_modules nests. */
async function installedNames(root: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    names.push(entry.name);
    names.push(...(await installedNames(join(root, entry.name))));
  }
  return names;
}

test("a default install of the packed package contains no AWS, Azure or Google Cloud SDK", async () => {
  const dir = await tempDir("blob-install");
  try {
    const tarball = join(dir, "grovestore.tgz");
    await writeFile(tarball, await packTarball(dir));
    const project = join(dir, "project");
    await mkdir(project);
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({
        name: "default-install",
        private: true,
        dependencies: { "@clockgrove/grovestore": `file:${tarball}` },
      }),
    );
    // npm never installs optional peers; a package with no dependencies needs no registry.
    await run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts=false"], {
      cwd: project,
      timeout: 120_000,
      shell: process.platform === "win32",
      env: { ...process.env, npm_config_cache: join(dir, "npm-cache") },
    });

    const modules = join(project, "node_modules");
    assert.ok(existsSync(join(modules, "@clockgrove", "grovestore", "package.json")));
    const vendors = ["@aws-sdk", "@azure", "@google-cloud", "google-auth-library"];
    for (const vendor of vendors) assert.equal(existsSync(join(modules, vendor)), false);
    assert.deepEqual(
      (await installedNames(modules)).filter(
        (name) => vendors.includes(name) || name.startsWith("client-s3"),
      ),
      [],
    );
  } finally {
    await cleanup(dir);
  }
});

test("the tarball verifier accepts stable 0.x and 1.x releases only", () => {
  for (const version of ["0.3.0", "1.0.0", "1.12.34"])
    assert.equal(isReleaseVersion(version), true, version);
  for (const version of ["1.0", "1.01.0", "1.0.00", "1.0.0-rc.1", "2.0.0"])
    assert.equal(isReleaseVersion(version), false, version);
});

test("the packed tarball installs into a scratch project, resolves to built JavaScript and runs the README's file:// quick start", async () => {
  const dir = await tempDir("blob-verify");
  try {
    const tarball = join(dir, "grovestore.tgz");
    await writeFile(tarball, await packTarball(dir));
    const report = await verifyTarball(tarball);
    assert.match(
      report.join("\n"),
      /^installs offline\nresolves to dist\/index\.js\ntypes dist\/index\.d\.ts\npublic, version [01]\.\d+\.\d+\nruns the grovestore command\nquick start: 5 lines as the README says$/,
    );
  } finally {
    await cleanup(dir);
  }
});

test("verify-tarball runs as the entry point when reached through a symlinked folder", async () => {
  const dir = await tempDir("blob-verify-link");
  try {
    const link = join(dir, "scripts");
    await symlink(resolve(import.meta.dirname, "..", "scripts"), link, "junction");
    await assert.rejects(
      run(process.execPath, [join(link, "verify-tarball.ts")]),
      (error: { code?: number; stderr?: string }) => {
        assert.equal(error.code, 2);
        assert.match(error.stderr ?? "", /^usage: node scripts\/verify-tarball\.ts/);
        return true;
      },
    );
  } finally {
    await cleanup(dir);
  }
});
