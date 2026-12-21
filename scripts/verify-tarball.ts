import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expectedLines, extractBlocks, stdoutMismatch } from "./readme-snippets.ts";

const run = promisify(execFile);
const NAME = "@clockgrove/grovestore";

/** From 1.0, only major releases may break the API. Minor and patch releases preserve it. */
export function isReleaseVersion(version: string): boolean {
  return /^[01]\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version);
}

/** Installs the tarball into a fresh project, checks how it resolves, runs its command and the README's
 * `file://` quick start. Returns one line per passed check; throws on the first mismatch. */
export async function verifyTarball(tarball: string): Promise<string[]> {
  const report: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "verify-tarball-"));
  try {
    const project = join(root, "project");
    await mkdir(project);
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ name: "verify-tarball", private: true, type: "module" }),
    );
    const win = process.platform === "win32";
    const env = { ...process.env, npm_config_cache: join(root, "npm-cache") };
    await run(
      win ? "npm.cmd" : "npm",
      ["install", resolve(tarball), "--offline", "--no-audit", "--no-fund"],
      { cwd: project, env, shell: win, timeout: 120_000 },
    );
    report.push("installs offline");

    const installed = join(project, "node_modules", NAME);
    const { stdout } = await run(
      process.execPath,
      ["--input-type=module", "-e", `console.log(import.meta.resolve(${JSON.stringify(NAME)}))`],
      { cwd: project },
    );
    const resolved = await realpath(fileURLToPath(stdout.trim()));
    const expected = await realpath(join(installed, "dist", "index.js"));
    if (resolved !== expected) throw new Error(`resolves to ${resolved}, not ${expected}`);
    report.push("resolves to dist/index.js");

    const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8")) as {
      private?: unknown;
      version?: string;
      exports?: Record<string, { types?: string }>;
    };
    if (manifest.exports?.["."]?.types !== "./dist/index.d.ts") {
      throw new Error(`exports["."].types is ${manifest.exports?.["."]?.types}`);
    }
    if (!existsSync(join(installed, "dist", "index.d.ts"))) throw new Error("no dist/index.d.ts");
    report.push("types dist/index.d.ts");
    if ("private" in manifest) throw new Error("package.json is still private");
    if (!isReleaseVersion(manifest.version ?? "")) {
      throw new Error(`version ${manifest.version} is not a stable 0.x or 1.x release`);
    }
    report.push(`public, version ${manifest.version}`);

    const command = join("node_modules", ".bin", win ? "grovestore.cmd" : "grovestore");
    const help = await run(command, ["--help"], { cwd: project, shell: win, timeout: 60_000 });
    if (!help.stdout.startsWith("usage:")) throw new Error("the grovestore command does not run");
    report.push("runs the grovestore command");

    const readme = await readFile(join(installed, "README.md"), "utf8");
    const code = extractBlocks("README.md", readme)
      .filter((block) => block.lang === "ts")
      .map((block) => block.code)
      .find((block) => block.includes("openBlobStore(pathToFileURL("));
    if (!code) throw new Error("README has no file:// quick start");
    await writeFile(join(project, "quickstart.ts"), code);
    const out = await run(process.execPath, ["quickstart.ts"], { cwd: project, timeout: 60_000 });
    const mismatch = stdoutMismatch(code, out.stdout);
    if (mismatch) throw new Error(`quick start does not print what the README says: ${mismatch}`);
    const want = expectedLines(code);
    report.push(`quick start: ${want.length} lines as the README says`);
    return report;
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main) {
  const tarball = process.argv[2];
  if (!tarball) {
    console.error("usage: node scripts/verify-tarball.ts <tarball.tgz>");
    process.exit(2);
  }
  try {
    for (const line of await verifyTarball(tarball)) console.log(line);
  } catch (error) {
    console.error(`verify-tarball: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
