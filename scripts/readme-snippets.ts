// The documentation's snippet convention, shared by test/docs-snippets.integration.test.ts and
// scripts/verify-tarball.ts: fenced blocks, and the stdout a `ts` block expects. Every line holding
// `console.log(` and ending in a `// text` comment expects one stdout line matching `text`, in order;
// in `text`, `<...>` matches any non-empty text and the rest is literal.

export interface Block {
  file: string;
  line: number;
  lang: string;
  code: string;
}

export function extractBlocks(file: string, markdown: string): Block[] {
  const blocks: Block[] = [];
  const lines = markdown.split(/\r?\n/);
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

/** Splits a program's stdout into lines, none for empty output. */
export function stdoutLines(stdout: string): string[] {
  const trimmed = stdout.trim();
  return trimmed === "" ? [] : trimmed.split(/\r?\n/);
}

/** Why `stdout` does not print what `code`'s comments expect, or undefined when it does. */
export function stdoutMismatch(code: string, stdout: string): string | undefined {
  const actual = stdoutLines(stdout);
  const expected = expectedLines(code);
  if (actual.length !== expected.length) {
    return `printed ${actual.length} lines, expected ${expected.length}; stdout was:\n${stdout}`;
  }
  const index = expected.findIndex((pattern, i) => !matchesExpected(pattern, actual[i] as string));
  if (index === -1) return undefined;
  return `line ${index + 1}: expected ${expected[index]}, got ${actual[index]}`;
}
