import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");

function directories(path: string) {
  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function frontMatter(path: string, required: string[]) {
  const header = /^---\n([\s\S]*?)\n---\n/.exec(
    readFileSync(path, "utf8").replaceAll("\r\n", "\n"),
  );
  assert.ok(header?.[1], `Missing front matter in ${path}`);
  const lines = header[1].split("\n");
  for (const line of required) {
    assert.ok(lines.includes(line), `Missing ${line} in ${path}`);
  }
  return lines;
}

test("trigger cases grade Skill calls and require each skill in at least two requests", () => {
  const triggers = join(root, "evals", "triggers");
  const skills = directories(join(root, "skills"));
  assert.ok(skills.length > 0);
  const counts = new Map(skills.map((skill) => [skill, 0]));

  for (const name of directories(triggers)) {
    const path = join(triggers, name);
    assert.ok(readFileSync(join(path, "case.yaml"), "utf8").includes('schema_version: "1.1"'));
    frontMatter(join(path, "prompt.md"), [
      "tags: [triggers]",
      "runs: 3",
      "max_turns: 2",
      "timeout_seconds: 120",
      "allowed_tools: [Skill, Read]",
    ]);

    const graders = join(path, "graders");
    const files = readdirSync(graders).filter((file) => file.endsWith(".md"));
    assert.ok(files.length > 0, `No graders in ${name}`);
    let required: string | undefined;
    const excluded: string[] = [];
    for (const file of files) {
      const grader = join(graders, file);
      const lines = frontMatter(grader, ["type: tool_used", "tool: Skill", "arm: both"]);
      if (lines.includes("input_match: 'grovestore'")) {
        assert.ok(lines.includes("min: 0") && lines.includes("max: 0"), grader);
        assert.equal(files.length, 1, name);

        continue;
      }

      const skill = skills.find((candidate) =>
        lines.includes(String.raw`input_match: '"skill"\s*:\s*"(?:[\w-]+:)?${candidate}"'`),
      );
      assert.ok(skill, `Expected a whole skill name in ${grader}`);
      if (lines.includes("min: 1")) {
        assert.equal(required, undefined, name);
        required = skill;
      } else {
        assert.ok(lines.includes("min: 0") && lines.includes("max: 0"), grader);
        excluded.push(skill);
      }
    }
    if (required) {
      assert.ok(!excluded.includes(required), name);
      counts.set(required, (counts.get(required) ?? 0) + 1);
    } else {
      assert.equal(excluded.length, 0, `Missing required skill in ${name}`);
    }
  }

  for (const [skill, count] of counts) {
    assert.ok(count >= 2, `Only ${count} requests require ${skill}`);
  }
});
