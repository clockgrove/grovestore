import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { PACKAGE_DIR, packedWorkersGraph } from "./helpers/workers.ts";

const workerSource = `
import { openBlobStore, openFiles, serveStore } from "./${PACKAGE_DIR}/dist/core.js";

const store = await openBlobStore("memory://w");
const files = openFiles(store);
const handler = serveStore(files, {
  basePath: "/files",
  authorize: (call) =>
    call.request.headers.get("authorization") === "Bearer ok" && { prefix: "public/", maxSize: 1000 },
});

export default {
  async fetch(request) {
    const limit = request.headers.get("x-test-limit");
    if (limit === null) return handler(request);
    const target = request.headers.get("x-test-route") === "files" ? files : store;
    const errors = [];
    const upload = serveStore(target, {
      authorize: () => ({ maxSize: limit === "text" ? "2" : Number(limit) }),
      onError: (error) => errors.push(String(error)),
    });
    const response = await upload(request);
    const hash = new URL(request.url).pathname.slice(1);
    return Response.json({
      status: response.status,
      body: await response.json(),
      errors,
      stored: await store.has(hash),
    });
  },
};
`;

const auth = { authorization: "Bearer ok" };

test("serveStore answers uploads, downloads and refusals inside the Workers runtime", {
  timeout: 180_000,
}, async () => {
  const dir = await tempDir("serve-workers-run");
  let mf: Miniflare | undefined;
  try {
    const graph = await packedWorkersGraph(dir);
    assert.deepEqual(graph.missing, []);
    const modules: Record<string, { type: "esm"; contents: string }> = {
      "worker.js": { type: "esm", contents: workerSource },
    };
    for (const [path, contents] of graph.modules)
      modules[`${PACKAGE_DIR}/${path}`] = { type: "esm", contents };
    mf = new Miniflare({
      telemetry: { enabled: false },
      cf: false,
      workers: [
        {
          config: {
            name: "grovestore-serve",
            compatibilityDate: "2026-01-01",
            compatibilityFlags: ["nodejs_compat", "disable_nodejs_fs_module"],
            manifest: { mainModule: "worker.js", modules },
          },
        },
      ],
    });
    const url = "http://localhost/files/public/a.txt";
    const put = (target: string, body: string, headers: Record<string, string> = auth) =>
      mf?.dispatchFetch(target, { method: "PUT", body, headers });

    const hash = createHash("sha256").update("x").digest("hex");
    for (const route of ["files", "blobs"]) {
      for (const limit of ["NaN", "-1", "1.5", "text", "0"]) {
        const result = await put(`http://localhost/${hash}`, "x", {
          "x-test-route": route,
          "x-test-limit": limit,
        });
        const over = limit === "0";
        assert.deepEqual(
          await result?.json(),
          {
            status: over ? 413 : 500,
            body: {
              error: over ? { kind: "invalid_input", reason: "too_large" } : { kind: "internal" },
            },
            errors: over
              ? []
              : ["TypeError: authorize must return a non-negative safe integer for maxSize"],
            stored: false,
          },
          `${route} maxSize ${limit}`,
        );
      }
    }

    const created = await put(url, "hello workers");
    assert.equal(created?.status, 201, await created?.clone().text());
    const entry = (await created?.json()) as Record<string, unknown>;
    assert.equal(entry.name, "public/a.txt");
    assert.equal(entry.size, 13);

    const got = await mf.dispatchFetch(url, { headers: auth });
    assert.equal(got.status, 200);
    assert.equal(await got.text(), "hello workers");
    assert.match(got.headers.get("content-disposition") ?? "", /^attachment/);
    const etag = got.headers.get("etag");
    assert.ok(etag);

    const same = await mf.dispatchFetch(url, { headers: { ...auth, "if-none-match": etag } });
    assert.equal(same.status, 304);

    const ranged = await mf.dispatchFetch(url, { headers: { ...auth, range: "bytes=0-2" } });
    assert.equal(ranged.status, 206);
    assert.equal(await ranged.text(), "hel");

    const anonymous = await put(url, "nope", {});
    assert.equal(anonymous?.status, 403);
    const denied = (await anonymous?.json()) as { error: { kind: string } };
    assert.equal(denied.error.kind, "forbidden");

    const outside = await put("http://localhost/files/other/a.txt", "nope");
    assert.equal(outside?.status, 403);
    const outsideBody = (await outside?.json()) as { error: { kind: string; reason?: string } };
    assert.equal(outsideBody.error.kind, "forbidden");
    assert.equal(outsideBody.error.reason, "outside_prefix");

    const large = await put("http://localhost/files/public/big.bin", "x".repeat(1001));
    assert.equal(large?.status, 413);
  } finally {
    await mf?.dispose();
    await cleanup(dir);
  }
});
