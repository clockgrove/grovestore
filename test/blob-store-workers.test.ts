import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { packTarball, tarFiles } from "./helpers/pack.ts";

const PACKAGE_DIR = "node_modules/@clockgrove/grovestore";

type Graph = {
  entry: string;
  modules: Map<string, string>;
  nodeSpecifiers: Set<string>;
  missing: string[];
};

/** Packs the package, resolves the Workers entry as Wrangler does (`exports["."].workerd.default`)
 * and walks its static relative imports through the packed JavaScript. */
async function packedWorkersGraph(dir: string): Promise<Graph> {
  const files = new Map(tarFiles(await packTarball(dir)).map((f) => [f.name, f.body]));
  const manifest = JSON.parse(files.get("package/package.json")?.toString("utf8") ?? "") as {
    exports: { ".": { workerd: { default: string } } };
  };
  const entry = posix.normalize(manifest.exports["."].workerd.default);
  const graph: Graph = { entry, modules: new Map(), nodeSpecifiers: new Set(), missing: [] };
  const pending = [entry];
  const importPattern =
    /(?:\bimport|\bexport)\s*(?:[^'"();]*?\sfrom\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (let path = pending.pop(); path; path = pending.pop()) {
    if (graph.modules.has(path)) continue;
    const body = files.get(`package/${path}`);
    if (!body) {
      graph.missing.push(path);
      continue;
    }
    const source = body.toString("utf8");
    graph.modules.set(path, source);
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2] ?? "";
      if (specifier.startsWith(".")) pending.push(posix.join(posix.dirname(path), specifier));
      else graph.nodeSpecifiers.add(specifier);
    }
  }
  return graph;
}

const workerSource = `
import { StoreError, isStoreError, openBlobStore } from "./${PACKAGE_DIR}/dist/core.js";

const files = new Map();
const memAdapter = {
  scheme: "mem",
  async open() {
    return {
      async describe() { return { scheme: "mem" }; },
      async get(hash) {
        const bytes = files.get(hash);
        return bytes ? new Uint8Array(bytes) : undefined;
      },
      async has(hash) { return files.has(hash); },
      async put(hash, bytes) { files.set(hash, new Uint8Array(bytes)); },
      async stat(hash) {
        const bytes = files.get(hash);
        return bytes ? { size: bytes.byteLength } : undefined;
      },
      async getStream(hash) {
        const bytes = files.get(hash);
        if (!bytes) return undefined;
        return new Blob([bytes]).stream();
      },
    };
  },
};

async function failure(run) {
  try {
    await run();
    return { threw: false };
  } catch (error) {
    return {
      threw: true,
      isStoreError: isStoreError(error),
      kind: error.kind,
      operation: error.details?.operation,
    };
  }
}

async function drain(stream) {
  return Array.from(new Uint8Array(await new Response(stream).arrayBuffer()));
}

export default {
  async fetch() {
    try {
      const store = await openBlobStore("mem://test", { adapters: [memAdapter] });
      const bytes = new TextEncoder().encode("hello workers");
      const hash = await store.put(bytes);
      const streamed = new TextEncoder().encode("streamed bytes");
      const streamedHash = await crypto.subtle.digest("SHA-256", streamed).then((d) =>
        Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""));
      await store.putStream(streamedHash, new Blob([streamed]).stream(), { size: streamed.byteLength });
      const absent = "0".repeat(64);
      const textHash = await store.put("put as text");
      const jsonHash = await store.put('{"k":[1,2]}');
      const bodyHash = await store.put(new Blob(["from a blob"]));
      const view = store.readonly();
      const described = await view.describe();
      const result = {
        textRead: await store.blob(textHash).text(),
        jsonRead: await store.blob(jsonHash).json(),
        blobRead: await store.blob(bodyHash).text(),
        putStream: await failure(() => store.put(new Blob(["from a stream"]).stream())),
        viewRead: await view.blob(textHash).text(),
        viewHasPut: "put" in view,
        viewReadonly: described.readonly,
        viewPutState: described.operations.put.state,
        hash,
        streamedHash,
        got: Array.from(await store.get(hash)),
        streamed: await drain(await store.getStream(streamedHash)),
        has: await store.has(hash),
        hasStreamed: await store.has(streamedHash),
        hasAbsent: await store.has(absent),
        stat: await store.stat(hash),
        putFile: await failure(() => store.putFile("/x")),
        getFile: await failure(() => store.getFile(hash, "/x")),
        errorClass: typeof StoreError,
        s3: await failure(() => openBlobStore("s3://bucket?region=us-east-1")),
      };
      return Response.json(result);
    } catch (error) {
      return Response.json({ error: String(error), stack: error?.stack }, { status: 500 });
    }
  },
};
`;

test("the Workers entry of the packed package imports no Node file module", {
  timeout: 180_000,
}, async () => {
  const dir = await tempDir("blob-workers-graph");
  try {
    const graph = await packedWorkersGraph(dir);
    assert.equal(graph.entry, "dist/core.js");
    assert.deepEqual(graph.missing, []);
    assert.ok(graph.modules.size > 1);
    const specifiers = [...graph.nodeSpecifiers];
    assert.deepEqual(specifiers.filter((s) => s.startsWith("node:")).sort(), [
      "node:crypto",
      "node:stream",
    ]);
    // The s3 adapter's SDK is an optional peer, loaded only when an s3 store opens.
    assert.ok(specifiers.every((s) => s.startsWith("node:") || s.startsWith("@aws-sdk/")));
  } finally {
    await cleanup(dir);
  }
});

test("the Workers entry loads without Node's file modules and serves a custom adapter", {
  timeout: 180_000,
}, async () => {
  const dir = await tempDir("blob-workers-run");
  let mf: Miniflare | undefined;
  try {
    const graph = await packedWorkersGraph(dir);
    const modules: Record<string, { type: "esm"; contents: string }> = {
      "worker.js": { type: "esm", contents: workerSource },
    };
    for (const [path, contents] of graph.modules)
      modules[`${PACKAGE_DIR}/${path}`] = { type: "esm", contents };
    mf = new Miniflare({
      telemetry: { enabled: false },
      cf: false, // no download of request.cf data: the test reaches no host
      workers: [
        {
          config: {
            name: "grovestore-core",
            compatibilityDate: "2026-01-01",
            compatibilityFlags: ["nodejs_compat", "disable_nodejs_fs_module"],
            manifest: { mainModule: "worker.js", modules },
          },
        },
      ],
    });
    const response = await mf.dispatchFetch("http://localhost/");
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const result = JSON.parse(text) as Record<string, unknown>;

    const bytes = Buffer.from("hello workers");
    const streamed = Buffer.from("streamed bytes");
    const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const { s3: _s3, ...rest } = result;
    assert.deepEqual(rest, {
      hash: sha(bytes),
      streamedHash: sha(streamed),
      got: [...bytes],
      streamed: [...streamed],
      has: true,
      hasStreamed: true,
      hasAbsent: false,
      stat: { size: bytes.length },
      putFile: { threw: true, isStoreError: true, kind: "unsupported", operation: "putFile" },
      getFile: { threw: true, isStoreError: true, kind: "unsupported", operation: "getFile" },
      errorClass: "function",
      textRead: "put as text",
      jsonRead: { k: [1, 2] },
      blobRead: "from a blob",
      putStream: { threw: true, isStoreError: true, kind: "unsupported", operation: "put" },
      viewRead: "put as text",
      viewHasPut: false,
      viewReadonly: true,
      viewPutState: "unsupported",
    });
    // s3 is built in: with no AWS SDK bundled, opening reaches the adapter, not unknown_scheme.
    const s3 = result.s3 as { threw: boolean; kind?: string };
    assert.equal(s3.threw, true);
    assert.notEqual(s3.kind, "unknown_scheme");
  } finally {
    await mf?.dispose();
    await cleanup(dir);
  }
});
