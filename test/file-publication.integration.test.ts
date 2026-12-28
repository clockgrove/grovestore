import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { openBlobStore, openFiles } from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

// Stop inside the writer, without letting its finally blocks run.
const writer = `
  import fsp from "node:fs/promises";
  import { openBlobStore, openFiles } from "./src/index.ts";
  const [, uri, method, when, body] = process.argv;
  const store = await openBlobStore(uri);
  const rename = fsp.rename;
  fsp.rename = async (from, to) => {
    if (when === "after") await rename(from, to);
    if (process.platform === "win32") process.exit(42);
    process.kill(process.pid, "SIGKILL");
  };
  if (method === "put") await store.put(body);
  else for await (const result of openFiles(store).importOriginals({ prefix: "" })) {}
`;

for (const method of ["put", "import"]) {
  for (const when of ["before", "after"]) {
    test(`put and import succeed after killing ${method} ${when} rename`, async (t) => {
      for (const retry of ["put", "import"]) {
        const dir = await tempDir("killed");
        t.after(() => cleanup(dir));
        const uri = pathToFileURL(dir).href;
        const body = "whole content";
        const hash = sha256Hex(body);
        await writeFile(join(dir, "original"), body);
        const child = spawnSync(
          process.execPath,
          ["--input-type=module", "-e", writer, uri, method, when, body],
          { encoding: "utf8" },
        );
        if (process.platform === "win32") assert.equal(child.status, 42, child.stderr);
        else assert.equal(child.signal, "SIGKILL", child.stderr);
        const store = await openBlobStore(uri);
        assert.equal(await store.has(hash), when === "after");
        if (retry === "put") assert.equal(await store.put(body), hash);
        else {
          const kinds = [];
          for await (const result of openFiles(store).importOriginals({ prefix: "" }))
            kinds.push(result.kind);
          assert.deepEqual(kinds, ["imported"]);
        }
        assert.deepEqual(await store.get(hash), new TextEncoder().encode(body));
      }
    });
  }
}
