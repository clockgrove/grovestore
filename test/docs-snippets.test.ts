// Runs every fenced code block of README.md, docs/**/*.md and skills/**/*.md.
//
// - `ts`: a complete program, run with `node snippet.ts` in a temp folder. "@clockgrove/grovestore"
//   resolves to src/ through a shim whose `openBlobStore` also knows the s3 adapter over the offline
//   S3 stand-in (an R2 profile, one fresh stand-in per opened store), and whose `s3Adapter` is that
//   adapter over one stand-in that also serves `fetch` (for the suite's share and upload links). Each
//   stand-in verifies SigV4 against the R2_* key pairs in the environment. A presigned URL
//   (`X-Amz-Signature`) fetched with a PUT goes to the stand-in of the store the program opened most
//   recently (the suite's stand-in before any is opened). One fetched with a GET goes to that stand-in
//   first, and to the suite's stand-in when the first answers 404; any other fetch goes to the real
//   `fetch`. Every line holding `console.log(` and ending in a `// text` comment
//   expects one stdout line matching `text`, in order; for a call over several lines the comment goes
//   on the line that ends it. In `text`, `<...>` matches any non-empty text and the rest is literal.
//   The program must print nothing else, and a block without such lines must print nothing.
//   A snippet's other bare imports resolve from the checkout's node_modules, linked into the folder.
// - `sh`: `npm install` lines, each run with `--offline` in a fresh app folder. A line names this
//   package, either bare (`@clockgrove/grovestore`, rewritten to the packed tarball, which stands in
//   for the registry's copy offline) or as its packed tarball (`./<name>-<version>.tgz`, as
//   `pnpm pack` writes it; the test packs it there), or a peer with its advertised caret range.
//   Offline, use the installed SDK at the lower bound. Each package must import from the app.
// - Any other fence language, or none, fails.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { SDK_PACKAGES } from "../src/index.ts";
import { AGENT_SDK_PACKAGES, installCommand, UI_PACKAGES } from "../src/sdk.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { packTarball } from "./helpers/pack.ts";
import {
  type Block,
  expectedLines,
  extractBlocks,
  matchesExpected,
  stdoutMismatch,
} from "../scripts/readme-snippets.ts";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const specifier = "@clockgrove/grovestore";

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
  devDependencies: Record<string, string>;
  exports: Record<string, { default: string } | string>;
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

const { s3, az, gs } = SDK_PACKAGES;
const sdkCommands = {
  "s3.base": installCommand(s3.base),
  "az.base": installCommand(az.base),
  "gs.base": installCommand(gs.base),
  "vercel-blob.base": installCommand(SDK_PACKAGES["vercel-blob"].base),
  "s3.profile": installCommand([s3.profile]),
  "s3.identity": installCommand([s3.identity]),
  "az.identity": installCommand([az.identity]),
  "gs.identity": installCommand([gs.identity]),
  "ai-sdk.base": installCommand(AGENT_SDK_PACKAGES["ai-sdk"]),
  "openai-agents.base": installCommand(AGENT_SDK_PACKAGES["openai-agents"]),
  "claude-agent-sdk.base": installCommand(AGENT_SDK_PACKAGES["claude-agent-sdk"]),
  "mcp.base": installCommand(AGENT_SDK_PACKAGES.mcp),
  "react.base": installCommand(UI_PACKAGES.react),
  "vue.base": installCommand(UI_PACKAGES.vue),
  "svelte.base": installCommand(UI_PACKAGES.svelte),
};

/** Each agent and browser entry point's specifier and the source file behind its built file. */
const entrySources = Object.entries(pkg.exports).flatMap(([subpath, target]) =>
  typeof target === "object" &&
  /^\.\/(ai-sdk|openai-agents|claude-agent-sdk|browser|react|vue|svelte)$/.test(subpath)
    ? [
        [
          `${pkg.name}${subpath.slice(1)}`,
          target.default.replace(/^\.\/dist\/(.*)\.js$/, "src/$1.ts"),
        ],
      ]
    : [],
);

/** Rewrites imports the snippet cannot resolve from a temp folder: this package's agent entry
 * points to src/, and a devDependency to where the checkout resolves it. */
function rewriteImports(code: string): string {
  const quoted = /\b(from\s*|import\s*\(\s*)"([^"]+)"/g;
  return code.replace(quoted, (whole, lead: string, spec: string) => {
    const entry = entrySources.find(([name]) => name === spec);
    if (entry) return `${lead}${JSON.stringify(pathToFileURL(join(root, entry[1]!)).href)}`;
    const name = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]!;
    if (!Object.hasOwn(pkg.devDependencies, name)) return whole;
    return `${lead}${JSON.stringify(import.meta.resolve(spec))}`;
  });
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
          const range = pkg.peerDependencies[name];
          assert.ok(range, `${word} is neither ./${tarballName} nor a peer dependency`);
          assert.equal(word.slice(at + 1), range, `${name} must use ${range}`);
          assert.ok(!words.includes("--save-exact"));
          assert.ok(Object.values(sdkCommands).includes(line.trim()), line);
          const local = await realpath(join(root, "node_modules", name));
          const manifest = JSON.parse(await readFile(join(local, "package.json"), "utf8")) as {
            version: string;
          };
          assert.equal(
            `^${manifest.version}`,
            range,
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
  S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  S3_BUCKET: "bucket",
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret-example",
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
const keys = {};
for (const [id, secret] of [
  [process.env.R2_ACCESS_KEY_ID, process.env.R2_SECRET_ACCESS_KEY],
  [process.env.AWS_ACCESS_KEY_ID, process.env.AWS_SECRET_ACCESS_KEY],
]) if (id && secret) keys[id] = secret;
const suiteStub = createS3Stub("r2", { keys });
let latestStub = suiteStub;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = input instanceof Request ? input : undefined;
  const url = String(request?.url ?? input);
  const method = init?.method ?? request?.method ?? "GET";
  if (!url.includes("X-Amz-Signature")) return realFetch(input, init);
  if (method.toUpperCase() === "PUT") return latestStub.fetch(input, init);
  return latestStub.fetch(input, init).then((response) =>
    response.status === 404 && latestStub !== suiteStub ? suiteStub.fetch(input, init) : response,
  );
};
export const s3Adapter = createS3Adapter({ requestHandler: suiteStub });
export const openBlobStore: typeof open = (uri, options = {}) => {
  latestStub = createS3Stub("r2", { keys });
  return open(uri, {
    ...options,
    adapters: [createS3Adapter({ requestHandler: latestStub }), ...(options.adapters ?? [])],
  });
};
`,
    );
    await symlink(join(root, "node_modules"), join(dir, "node_modules"), "junction");
    await writeFile(
      join(dir, "snippet.ts"),
      rewriteImports(code.replaceAll(`"${specifier}"`, `"./grovestore.ts"`)),
    );
    return await run(process.execPath, ["snippet.ts"], { cwd: dir, timeout: 60_000, env });
  } finally {
    await cleanup(dir);
  }
}

async function runProgram(block: Block): Promise<void> {
  const { stdout } = await execSnippet(block.code, { ...process.env, ...r2Env });
  assert.equal(stdoutMismatch(block.code, stdout), undefined);
}

test("the matcher treats <...> as any text and the rest as literal", () => {
  assert.ok(matchesExpected("a <who> b", "a me b"));
  assert.ok(matchesExpected("{ x: 1 }", "{ x: 1 }"));
  assert.ok(!matchesExpected("a <who> b", "a  b"));
  assert.ok(!matchesExpected("true", "true!"));
  assert.ok(!matchesExpected("a.c", "abc"));
  assert.deepEqual(expectedLines("console.log(1); // one\nconsole.log(2);\nx(); // no"), ["one"]);
  const code = "console.log(root); // <...>\nconsole.log(1); // 1";
  assert.equal(stdoutMismatch(code, "file:///x\r\n1\r\n"), undefined);
  assert.match(stdoutMismatch(code, "file:///x\n2\n") ?? "", /line 2: expected 1, got 2/);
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
test("inline SDK install commands match the optional packages for each adapter and credential", async () => {
  const commands: Record<string, string> = {};
  for (const path of files) {
    const text = await readFile(path, "utf8");
    for (const line of text.split("\n")) {
      for (const match of line.matchAll(/`(npm install [^`\n]+)`/g)) {
        const context = line.slice(0, match.index);
        const scheme = context.match(/`([\w-]+)(?:`|:\/\/)/)?.[1];
        assert.ok(scheme, line);
        const kind = context.match(/kind: "(\w+)"/)?.[1];
        const key = `${scheme}.${kind ?? "base"}`;
        assert.ok(!Object.hasOwn(commands, key), `duplicate install for ${key}`);
        commands[key] = match[1]!;
      }
    }
  }
  for (const [key, command] of Object.entries(commands))
    assert.equal(command, sdkCommands[key as keyof typeof sdkCommands], key);
  assert.deepEqual(Object.keys(commands).sort(), Object.keys(sdkCommands).sort());
});

const skillFiles = (await markdownFiles(join(root, "skills"))).sort();
test("each skill has a name, a description that fits its limit, live links and current install commands", async () => {
  for (const path of skillFiles) {
    const text = await readFile(path, "utf8");
    if (basename(path) === "SKILL.md") {
      const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? "";
      assert.equal(front.match(/^name: (.+)$/m)?.[1], basename(dirname(path)));
      const length = front.match(/^description: (.+)$/m)?.[1]?.length ?? 0;
      assert.ok(length > 0 && length <= 1024, `${path}: a description of ${length} characters`);
      assert.ok(text.split("\n").length < 500, `${path} is too long to load at once`);
    }
    for (const [, target = ""] of text.matchAll(/\]\(([^)#]+)[^)]*\)/g)) {
      const docs = "https://github.com/clockgrove/grovestore/blob/main/";
      const local = target.startsWith(docs)
        ? join(root, target.slice(docs.length))
        : join(dirname(path), target);
      assert.ok(existsSync(local), `${path} links to ${target}`);
    }
    for (const [, command = ""] of text.matchAll(/`(npm install [^`\n]+)`/g)) {
      assert.ok(Object.values(sdkCommands).includes(command), `${path}: ${command}`);
    }
  }
});

for (const path of [...files, ...skillFiles]) {
  const file = relative(root, path).replaceAll("\\", "/");
  for (const block of extractBlocks(file, await readFile(path, "utf8"))) {
    test(`${file}:${block.line} (${block.lang || "no language"})`, async () => {
      if (block.lang === "ts") await runProgram(block);
      else if (block.lang === "sh") await runInstall(block.code);
      else assert.fail(`unsupported fence language "${block.lang}"`);
    });
  }
}
