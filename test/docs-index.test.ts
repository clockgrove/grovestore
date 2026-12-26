import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const blob = "https://github.com/clockgrove/grovestore/blob/main/";
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\w\- ]/g, "")
    .replaceAll(" ", "-");

/** A page without its code blocks, whose lines are not headings or links. */
const prose = async (path: string) =>
  (await readFile(path, "utf8")).replaceAll("\r\n", "\n").replace(/^(`{3,})[\s\S]*?^\1$/gm, "");

const indexes = [
  ...["adapters", "concepts", "recipes", "reference"].map((name) => [`docs/${name}.md`, name]),
  ["skills/grovestore/SKILL.md", "references"],
  ["skills/grovestore-adapter/SKILL.md", "references"],
] as const;
for (const [index, folder] of indexes) {
  test(`${index} lists every file of ${folder}/ once, sorted`, async () => {
    const path = join(root, index as string);
    const listed = [...(await prose(path)).matchAll(/^- \[[^\]]*\]\(([^)#]+\.md)\)/gm)]
      .map((match) => match[1] as string)
      .filter((target) => dirname(target) === folder);
    const files = (await readdir(join(dirname(path), folder as string))).sort();
    assert.deepEqual(
      listed,
      files.map((name) => `${folder}/${name}`),
    );
  });
}

test("every link between the docs and skills reaches a file and a heading", async () => {
  const pages = ["README.md", "AGENTS.md", "CONTRIBUTING.md"].map((name) => join(root, name));
  for (const dir of ["docs", "skills", "examples"]) {
    for (const name of await readdir(join(root, dir), { recursive: true })) {
      if (name.endsWith(".md") && !name.includes("node_modules")) pages.push(join(root, dir, name));
    }
  }
  const dead: string[] = [];
  for (const page of pages) {
    for (const [, link = ""] of (await prose(page)).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/.test(link) && !link.startsWith(blob)) continue;
      const [path = "", anchor] = link.replace(blob, "").split("#");
      const base = link.startsWith(blob) ? root : dirname(page);
      const target = path ? join(base, path) : page;
      const known =
        existsSync(target) &&
        (!anchor ||
          [...(await prose(target)).matchAll(/^#+ (.+)$/gm)].some(
            (m) => slug(m[1] ?? "") === anchor,
          ));
      if (!known) dead.push(`${relative(root, page)}: ${link}`);
    }
  }
  assert.deepEqual(dead, []);
});
