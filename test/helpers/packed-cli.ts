import { execFile } from "node:child_process";
import { mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { cleanup, tempDir } from "./fixture.ts";
import { packTarball, tarFiles } from "./pack.ts";

const repoRoot = resolve(import.meta.dirname, "../..");
let packed: Promise<{ dir: string; cli: string }> | undefined;

async function pack() {
  const dir = await tempDir("packed-cli");
  const tarball = await packTarball(dir);
  const home = join(dir, "app", "node_modules", "@clockgrove", "grovestore");
  for (const { name, body } of tarFiles(tarball)) {
    const target = join(home, name.replace(/^package\//, ""));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body, { mode: name.endsWith("/cli.js") ? 0o755 : 0o644 });
  }
  const modules = join(dir, "app", "node_modules");
  const source = join(repoRoot, "node_modules");
  for (const entry of await readdir(source)) {
    if (entry === ".bin" || entry === ".pnpm" || entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      await mkdir(join(modules, entry), { recursive: true });
      for (const inner of await readdir(join(source, entry))) {
        if (`${entry}/${inner}` === "@clockgrove/grovestore") continue;
        await symlink(await realpath(join(source, entry, inner)), join(modules, entry, inner));
      }
    } else {
      await symlink(await realpath(join(source, entry)), join(modules, entry));
    }
  }
  return { dir, cli: join(home, "dist", "cli.js") };
}

/** Packs the package once per process and returns the path of the packed `dist/cli.js`. */
export async function packedCli(): Promise<string> {
  packed ??= pack();
  return (await packed).cli;
}

/** Removes the packed copy; call it from an `after` hook. */
export async function cleanPackedCli(): Promise<void> {
  if (packed) await cleanup((await packed).dir);
  packed = undefined;
}

export interface CliResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Runs the packed command; `input` goes to its stdin. */
export async function runPackedCli(
  args: string[],
  options: { input?: Buffer | string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<CliResult> {
  const cli = await packedCli();
  return new Promise((resolveRun) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { env: options.env ?? process.env, cwd: options.cwd, encoding: "buffer", timeout: 60_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolveRun({ code, stdout, stderr: stderr.toString("utf8") });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}
