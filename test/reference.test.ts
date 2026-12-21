import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { API } from "typescript/unstable/sync";
import * as groveStore from "../src/index.ts";

test("the reference lists exactly the runtime and type exports of src/index.ts", async () => {
  const page = await readFile(new URL("../docs/reference.md", import.meta.url), "utf8");
  const exports = page.match(/^## Exports\r?\n([\s\S]*?)^## /m)?.[1];
  assert.ok(exports);
  const values = [...exports.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((match) => match[1]);
  const types = exports.match(/^Types: (.+)$/m)?.[1];
  assert.ok(types);
  const documentedTypes = [...types.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  assert.deepEqual(values.sort(), Object.keys(groveStore).sort());

  const api = new API();
  try {
    const config = resolve(import.meta.dirname, "../tsconfig.json");
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config);
    assert.ok(project);
    const entry = project.program.getSourceFile(resolve(import.meta.dirname, "../src/index.ts"));
    assert.ok(entry);
    const symbol = project.checker.getSymbolAtLocation(entry);
    assert.ok(symbol);
    const names = project.checker.getExportsOfModule(symbol).map((item) => item.name);
    assert.deepEqual([...values, ...documentedTypes].sort(), names.sort());
  } finally {
    api.close();
  }
});
