import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { PACKAGE_DIR, packedWorkersGraph } from "./helpers/workers.ts";

type Modules = Record<string, { type: "esm"; contents: string }>;

function startWorker(modules: Modules, binding: string): Miniflare {
  return new Miniflare({
    telemetry: { enabled: false },
    cf: false, // no download of request.cf data: the test reaches no host
    workers: [
      {
        config: {
          name: "grovestore-r2",
          compatibilityDate: "2026-01-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: { mainModule: "worker.js", modules },
          env: { [binding]: { type: "r2" } },
        },
      },
    ],
  });
}

function packedModules(graph: Map<string, string>, worker: string): Modules {
  const modules: Modules = { "worker.js": { type: "esm", contents: worker } };
  for (const [path, contents] of graph)
    modules[`${PACKAGE_DIR}/${path}`] = { type: "esm", contents };
  return modules;
}

const suiteWorker = `
import { createR2Adapter } from "./${PACKAGE_DIR}/dist/core.js";
import { runStoreSuite } from "./${PACKAGE_DIR}/dist/blob-store-suite.js";

export default {
  async fetch(request, env) {
    try {
      const report = await runStoreSuite({
        adapter: createR2Adapter(env.BUCKET),
        uri: "r2://bucket/suite",
        place: (hash, bytes) => env.BUCKET.put("suite/sha256/" + hash, bytes),
      });
      return Response.json(report);
    } catch (error) {
      return Response.json({ error: String(error), stack: error?.stack }, { status: 500 });
    }
  },
};
`;

test("the r2 binding adapter passes the store suite inside workerd", {
  timeout: 600_000,
}, async () => {
  const dir = await tempDir("r2-workers-suite");
  let mf: Miniflare | undefined;
  try {
    const graph = await packedWorkersGraph(dir, ["dist/core.js", "dist/blob-store-suite.js"]);
    assert.deepEqual(graph.missing, []);
    mf = startWorker(packedModules(graph.modules, suiteWorker), "BUCKET");
    const response = await mf.dispatchFetch("http://localhost/");
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const report = JSON.parse(text) as {
      passed: boolean;
      checks: { name: string; status: string; error?: string }[];
    };
    const failed = report.checks.filter((c) => c.status === "failed");
    assert.ok(report.passed, `failed checks: ${JSON.stringify(failed, null, 2)}`);
    // Only what a binding cannot do (links) and what needs a file system is skipped.
    const skipped = report.checks.filter((c) => c.status === "skipped").map((c) => c.name);
    assert.deepEqual(skipped.sort(), [
      "abort get file",
      "files",
      "put unhashed",
      "put unsupported",
      "share",
      "upload link",
    ]);
  } finally {
    await mf?.dispose();
    await cleanup(dir);
  }
});

test("the docs' Worker stores and serves a file through an R2 binding", {
  timeout: 180_000,
}, async () => {
  const docs = await readFile(new URL("../docs/adapters/r2.md", import.meta.url), "utf8");
  const block = [...docs.matchAll(/```ts\n([\s\S]*?)```/g)]
    .map((m) => m[1] ?? "")
    .find((b) => b.includes("createR2Adapter") && b.includes("export default {"));
  assert.ok(block, "docs/adapters/r2.md has no R2 Worker block");
  const js = stripTypeScriptTypes(block, { mode: "strip" }).replace(
    /(["'])@clockgrove\/grovestore\1/,
    `"./${PACKAGE_DIR}/dist/core.js"`,
  );
  assert.ok(js.includes(`${PACKAGE_DIR}/dist/core.js`), "the import was not rewritten");

  const dir = await tempDir("r2-workers-docs");
  let mf: Miniflare | undefined;
  try {
    const graph = await packedWorkersGraph(dir);
    mf = startWorker(packedModules(graph.modules, js), "FILES");
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 10, 13]);
    const hash = createHash("sha256").update(bytes).digest("hex");

    const put = await mf.dispatchFetch("http://localhost/", { method: "PUT", body: bytes });
    assert.equal(put.status, 201);
    assert.equal(await put.text(), hash);

    const got = await mf.dispatchFetch(`http://localhost/${hash}`);
    assert.equal(got.status, 200);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), bytes);

    const absent = await mf.dispatchFetch(`http://localhost/${"0".repeat(64)}`);
    assert.equal(absent.status, 404);
    await absent.arrayBuffer();

    const malformed = await mf.dispatchFetch("http://localhost/not-a-hash");
    assert.equal(malformed.status, 404);
    await malformed.arrayBuffer();

    const bucket = await mf.getR2Bucket("FILES");
    const object = await bucket.get(`uploads/sha256/${hash}`);
    assert.ok(object, "the blob is not at uploads/sha256/<hash>");
    assert.deepEqual(Buffer.from(await object.arrayBuffer()), bytes);
  } finally {
    await mf?.dispose();
    await cleanup(dir);
  }
});
