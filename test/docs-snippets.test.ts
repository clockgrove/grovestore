// Runs every fenced code block of README.md and docs/**/*.md.
//
// - `ts`: a complete program, run with `node snippet.ts` in a temp folder. "@clockgrove/grovestore"
//   resolves to src/ through a shim whose `openBlobStore` also knows the s3 adapter over the offline
//   S3 stand-in (an R2 profile). Every line holding `console.log(` and ending in a `// text` comment
//   expects one stdout line matching `text`, in order; for a call over several lines the comment goes
//   on the line that ends it. In `text`, `<...>` matches any non-empty text and the rest is literal.
//   The program must print nothing else, and a block without such lines must print nothing.
// - `sh`: `npm install` lines, each run with `--offline` in a fresh app folder. A line names this
//   package, either bare (`@clockgrove/grovestore`, rewritten to the packed tarball, which stands in
//   for the registry's copy offline) or as its packed tarball (`./<name>-<version>.tgz`, as
//   `pnpm pack` writes it; the test packs it there), or a peer dependency pinned to its exact
//   version with `--save-exact`, which is rewritten to the checkout's installed copy of that
//   version, as `ts` blocks rewrite the import. Each package installed must then import from the
//   app.
// - Any other fence language, or none, fails.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { packTarball } from "./helpers/pack.ts";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const specifier = "@clockgrove/grovestore";

interface Block {
  file: string;
  line: number;
  lang: string;
  code: string;
}

export function extractBlocks(file: string, markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = /^(`{3,})\s*(\S*)\s*$/.exec(lines[i] ?? "");
    if (!open) continue;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !(lines[j] ?? "").startsWith(open[1] as string)) {
      body.push(lines[j] ?? "");
      j++;
    }
    blocks.push({ file, line: i + 1, lang: open[2] as string, code: body.join("\n") });
    i = j;
  }
  return blocks;
}

export function expectedLines(code: string): string[] {
  return code
    .split("\n")
    .filter((line) => line.includes("console.log("))
    .flatMap((line) => {
      const comment = /\/\/ (.+)$/.exec(line);
      return comment ? [(comment[1] as string).trim()] : [];
    });
}

export function matchesExpected(pattern: string, actual: string): boolean {
  const source = pattern
    .split(/(<[^>]*>)/)
    .map((part) => (/^<[^>]*>$/.test(part) ? ".+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${source}$`).test(actual);
}

async function markdownFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await markdownFiles(path)));
    else if (entry.name.endsWith(".md")) found.push(path);
  }
  return found;
}

const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
  name: string;
  version: string;
  peerDependencies: Record<string, string>;
};
const tarballName = `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`;

let packed: Promise<Buffer> | undefined;
async function tarball(): Promise<Buffer> {
  packed ??= (async () => {
    const dir = await tempDir("docs-pack");
    try {
      return await packTarball(dir);
    } finally {
      await cleanup(dir);
    }
  })();
  return packed;
}

async function runInstall(code: string): Promise<void> {
  const lines = code.split("\n").filter((line) => line.trim() !== "");
  assert.notEqual(lines.length, 0, "an empty sh block");
  const dir = await tempDir("docs-install");
  try {
    await writeFile(
      join(dir, "package.json"),
      '{ "name": "app", "private": true, "type": "module" }\n',
    );
    await writeFile(join(dir, tarballName), await tarball());
    const installed: string[] = [];
    for (const line of lines) {
      const words = line.trim().split(/\s+/);
      assert.deepEqual(words.slice(0, 2), ["npm", "install"], `not an install command: ${line}`);
      const args: string[] = [];
      for (const word of words.slice(2)) {
        if (word.startsWith("-")) {
          args.push(word);
        } else if (word === `./${tarballName}`) {
          args.push(word);
          installed.push(pkg.name);
        } else if (word === pkg.name) {
          args.push(`./${tarballName}`);
          installed.push(pkg.name);
        } else {
          const at = word.lastIndexOf("@");
          const name = at > 0 ? word.slice(0, at) : word;
          const pinned = pkg.peerDependencies[name];
          assert.ok(pinned, `${word} is neither ./${tarballName} nor a peer dependency`);
          assert.equal(word.slice(at + 1), pinned, `${name} must be pinned to ${pinned}`);
          assert.ok(words.includes("--save-exact"), `${line} needs --save-exact`);
          const local = await realpath(join(root, "node_modules", name));
          const manifest = JSON.parse(await readFile(join(local, "package.json"), "utf8")) as {
            version: string;
          };
          assert.equal(
            manifest.version,
            pinned,
            `the checkout installs ${name}@${manifest.version}`,
          );
          args.push(local);
          installed.push(name);
        }
      }
      const npm = process.platform === "win32" ? "npm.cmd" : "npm";
      await run(npm, ["install", ...args, "--offline", "--no-audit", "--no-fund"], {
        cwd: dir,
        timeout: 120_000,
        shell: process.platform === "win32",
      });
    }
    assert.notEqual(installed.length, 0, "the block installs nothing");
    await writeFile(
      join(dir, "check.mjs"),
      installed.map((name) => `await import(${JSON.stringify(name)});`).join("\n"),
    );
    await run(process.execPath, ["check.mjs"], { cwd: dir, timeout: 60_000 });
  } finally {
    await cleanup(dir);
  }
}

const r2Env = {
  R2_ACCOUNT_ID: "acct",
  R2_BUCKET: "bucket",
  R2_ACCESS_KEY_ID: "AKIDEXAMPLE",
  R2_SECRET_ACCESS_KEY: "secret-example",
};

/** Runs `code` as a program in a temp folder with "@clockgrove/grovestore" resolved to the shim. */
async function execSnippet(
  code: string,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string }> {
  const dir = await tempDir("docs-snippet");
  try {
    const src = pathToFileURL(join(root, "src/index.ts")).href;
    const stub = pathToFileURL(join(root, "test/helpers/s3-stub.ts")).href;
    await writeFile(
      join(dir, "grovestore.ts"),
      `import { createS3Adapter, openBlobStore as open } from ${JSON.stringify(src)};
import { createS3Stub } from ${JSON.stringify(stub)};
export * from ${JSON.stringify(src)};
export const openBlobStore: typeof open = (uri, options = {}) =>
  open(uri, {
    ...options,
    adapters: [createS3Adapter({ requestHandler: createS3Stub("r2") }), ...(options.adapters ?? [])],
  });
`,
    );
    await writeFile(
      join(dir, "snippet.ts"),
      code.replaceAll(`"${specifier}"`, `"./grovestore.ts"`),
    );
    return await run(process.execPath, ["snippet.ts"], { cwd: dir, timeout: 60_000, env });
  } finally {
    await cleanup(dir);
  }
}

async function runProgram(block: Block): Promise<void> {
  const { stdout } = await execSnippet(block.code, { ...process.env, ...r2Env });
  const actual = stdout.trim() === "" ? [] : stdout.trim().split("\n");
  const expected = expectedLines(block.code);
  assert.equal(actual.length, expected.length, `stdout was:\n${stdout}`);
  expected.forEach((pattern, index) => {
    assert.ok(
      matchesExpected(pattern, actual[index] as string),
      `line ${index + 1}: expected ${pattern}, got ${actual[index]}`,
    );
  });
}

test("the matcher treats <...> as any text and the rest as literal", () => {
  assert.ok(matchesExpected("a <who> b", "a me b"));
  assert.ok(matchesExpected("{ x: 1 }", "{ x: 1 }"));
  assert.ok(!matchesExpected("a <who> b", "a  b"));
  assert.ok(!matchesExpected("true", "true!"));
  assert.ok(!matchesExpected("a.c", "abc"));
  assert.deepEqual(expectedLines("console.log(1); // one\nconsole.log(2);\nx(); // no"), ["one"]);
});

test("the README's R2 credential source passes when its variables are unset", async () => {
  const readme = await readFile(join(root, "README.md"), "utf8");
  const block = extractBlocks("README.md", readme).find((b) => b.code.includes("CredentialSource"));
  assert.ok(block, "the README has no credential source snippet");
  for (const unset of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) {
    const env: Record<string, string | undefined> = { ...process.env, ...r2Env };
    delete env[unset];
    await assert.rejects(execSnippet(block.code, env), (error: { stderr?: string }) => {
      assert.match(error.stderr ?? "", /kind: 'unauthenticated'/, `without ${unset}`);
      return true;
    });
  }
});

const files = [join(root, "README.md"), ...(await markdownFiles(join(root, "docs"))).sort()];
for (const path of files) {
  const file = relative(root, path).replaceAll("\\", "/");
  for (const block of extractBlocks(file, await readFile(path, "utf8"))) {
    test(`${file}:${block.line} (${block.lang || "no language"})`, async () => {
      if (block.lang === "ts") await runProgram(block);
      else if (block.lang === "sh") await runInstall(block.code);
      else assert.fail(`unsupported fence language "${block.lang}"`);
    });
  }
}
