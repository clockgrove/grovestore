// Runs every fenced code block of README.md and docs/**/*.md.
//
// - `ts`: a complete program, run with `node snippet.ts` in a temp folder. "@clockgrove/grovestore"
//   resolves to src/ through a shim whose `openBlobStore` also knows the s3 adapter over the offline
//   S3 stand-in (an R2 profile). Every line holding `console.log(` and ending in a `// text` comment
//   expects one stdout line matching `text`, in order; for a call over several lines the comment goes
//   on the line that ends it. In `text`, `<...>` matches any non-empty text and the rest is literal.
//   The program must print nothing else, and a block without such lines must print nothing.
// - `sh`: `npm install` lines naming this package or a peer dependency pinned to its exact version.
//   They are checked, not run.
// - Any other fence language, or none, fails.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { cleanup, tempDir } from "./helpers/fixture.ts";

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
  peerDependencies: Record<string, string>;
};

function checkInstall(code: string): void {
  const lines = code.split("\n").filter((line) => line.trim() !== "");
  assert.notEqual(lines.length, 0, "an empty sh block");
  for (const line of lines) {
    const words = line.trim().split(/\s+/);
    assert.deepEqual(words.slice(0, 2), ["npm", "install"], `not an install command: ${line}`);
    for (const word of words.slice(2).filter((w) => !w.startsWith("-"))) {
      const at = word.lastIndexOf("@");
      const name = at > 0 ? word.slice(0, at) : word;
      const version = at > 0 ? word.slice(at + 1) : undefined;
      if (name === pkg.name) continue;
      const pinned = pkg.peerDependencies[name];
      assert.ok(pinned, `${word} is neither this package nor a peer dependency`);
      assert.equal(version, pinned, `${name} must be pinned to ${pinned}`);
      assert.ok(words.includes("--save-exact"), `${line} needs --save-exact`);
    }
  }
}

async function runProgram(block: Block): Promise<void> {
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
      block.code.replaceAll(`"${specifier}"`, `"./grovestore.ts"`),
    );
    const { stdout } = await run(process.execPath, ["snippet.ts"], {
      cwd: dir,
      timeout: 60_000,
      env: {
        ...process.env,
        R2_ACCOUNT_ID: "acct",
        R2_BUCKET: "bucket",
        R2_ACCESS_KEY_ID: "AKIDEXAMPLE",
        R2_SECRET_ACCESS_KEY: "secret-example",
      },
    });
    const actual = stdout.trim() === "" ? [] : stdout.trim().split("\n");
    const expected = expectedLines(block.code);
    assert.equal(actual.length, expected.length, `stdout was:\n${stdout}`);
    expected.forEach((pattern, index) => {
      assert.ok(
        matchesExpected(pattern, actual[index] as string),
        `line ${index + 1}: expected ${pattern}, got ${actual[index]}`,
      );
    });
  } finally {
    await cleanup(dir);
  }
}

test("the matcher treats <...> as any text and the rest as literal", () => {
  assert.ok(matchesExpected("a <who> b", "a me b"));
  assert.ok(matchesExpected("{ x: 1 }", "{ x: 1 }"));
  assert.ok(!matchesExpected("a <who> b", "a  b"));
  assert.ok(!matchesExpected("true", "true!"));
  assert.ok(!matchesExpected("a.c", "abc"));
  assert.deepEqual(expectedLines("console.log(1); // one\nconsole.log(2);\nx(); // no"), ["one"]);
});

const files = [join(root, "README.md"), ...(await markdownFiles(join(root, "docs"))).sort()];
for (const path of files) {
  const file = relative(root, path).replaceAll("\\", "/");
  for (const block of extractBlocks(file, await readFile(path, "utf8"))) {
    test(`${file}:${block.line} (${block.lang || "no language"})`, async () => {
      if (block.lang === "ts") await runProgram(block);
      else if (block.lang === "sh") checkInstall(block.code);
      else assert.fail(`unsupported fence language "${block.lang}"`);
    });
  }
}
