import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { API } from "typescript/sync";
import * as groveStore from "../src/index.ts";

test("the reference pages list exactly the runtime and type exports of src/index.ts", async () => {
  const folder = new URL("../docs/reference/", import.meta.url);
  const pages = await Promise.all(
    (await readdir(folder)).map((name) => readFile(new URL(name, folder), "utf8")),
  );
  const values = pages.flatMap((page) =>
    [...page.matchAll(/^\| `(\w+)`\s*\| (?:function|class|constant|adapter)\s*\|/gm)].map(
      (m) => m[1],
    ),
  );
  const documentedTypes = pages.flatMap((page) =>
    [...(page.match(/^Types: (.+)$/m)?.[1] ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]),
  );
  assert.deepEqual(values.sort(), Object.keys(groveStore).sort());

  const api = new API();
  try {
    const config = resolve(import.meta.dirname, "../tsconfig.json");
    const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config);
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
