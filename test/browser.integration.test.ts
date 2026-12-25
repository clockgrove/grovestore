import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { openBlobStore, openFiles, serveStore } from "../src/index.ts";
import {
  type Browser,
  browserSkip,
  launchBrowser,
  type Page,
  serveHandler,
} from "./helpers/browser.ts";
import { bundleEntry, define, root } from "./helpers/bundle.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const skip = browserSkip();
const GIB = 1024 ** 3;
const PART = 16 * 1024 * 1024;

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const pattern = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255);
const kB = (n: number) => Number((n / 1000).toFixed(1));

async function bundle(contents: string, extra: Record<string, unknown> = {}): Promise<string> {
  const out = await build({
    stdin: { contents, resolveDir: root, loader: "js" },
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    define,
    logLevel: "silent",
    ...extra,
  });
  return out.outputFiles?.[0]?.text ?? "";
}

const html = '<!doctype html><script type="module" src="/app.js"></script>';

interface Progress {
  phase: string;
  loaded: number;
  total?: number;
}
interface Failure {
  name: string;
  isStoreError: boolean;
  instance: boolean;
  kind?: string;
  details?: Record<string, unknown>;
}

describe("browser entry points in a real browser", { skip }, () => {
  let dir: string;
  let browser: Browser;
  let page: Page;
  let server: { url: string; close(): Promise<void> };
  let puts = 0;
  let corrupt = "";
  const pages: Record<string, { type: string; body: string }> = {};

  before(async () => {
    dir = await tempDir("browser");
    const blobs = await openBlobStore(pathToFileURL(dir).href);
    const handler = serveStore(openFiles(blobs), {
      basePath: "/files",
      reuseStored: true,
      authorize: ({ request, name }) => {
        if (request.headers.get("x-user") === "eve") return false;
        if (name.startsWith("typed/")) return { contentTypes: ["text/*"] };
        return true;
      },
    });
    const counted = async (request: Request): Promise<Response> => {
      if (request.method === "PUT") puts++;
      const response = await handler(request);
      if (
        corrupt &&
        request.method === "GET" &&
        new URL(request.url).pathname === `/files/${corrupt}`
      ) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        bytes[0] = (bytes[0] ?? 0) ^ 1;
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        return new Response(bytes, { status: response.status, headers });
      }
      return response;
    };
    const app = await bundle(`
      import * as grove from "./src/browser.ts";
      window.grove = grove;
      window.client = grove.createFileClient({ baseUrl: "/files" });
    `);
    pages["/index.html"] = { type: "text/html", body: html };
    pages["/app.js"] = { type: "text/javascript", body: app };
    server = await serveHandler(counted, pages);
    browser = await launchBrowser();
    page = await browser.open(`${server.url}/index.html`);
    await page.evaluate(`(() => {
      window.make = (n, name, type = "application/octet-stream") => {
        const a = new Uint8Array(n);
        for (let i = 0; i < n; i++) a[i] = (i * 31 + 7) & 255;
        return new File([a], name, { type });
      };
      window.workers = 0;
      const W = Worker;
      window.Worker = class extends W { constructor(...a) { super(...a); window.workers++; } };
      window.describe = (e) => ({
        name: e.name,
        isStoreError: window.grove.isStoreError(e),
        instance: e instanceof window.grove.StoreError,
        kind: e.kind, message: e.message, cause: String(e.cause),
        details: e.details,
      });
      return true;
    })()`);
  });

  after(async () => {
    await browser?.close();
    await server?.close();
    if (dir) await cleanup(dir);
  });

  const failure = (code: string) =>
    page.evaluate<Failure>(
      `(async () => { try { await (${code}); } catch (e) { return window.describe(e); } return { name: "none" }; })()`,
    );

  test("hashes in a worker, reports progress and uploads", async () => {
    const size = 3_000_000;
    const r = await page.evaluate<{
      progress: Progress[];
      skipped: boolean;
      hash: string;
      entrySize: number;
      workers: number;
    }>(`(async () => {
      const progress = [];
      const before = window.workers;
      const r = await window.client.upload(window.make(${size}, "first.bin"), {
        onProgress: (p) => progress.push(p),
      });
      return { progress, skipped: r.skipped, hash: r.hash, entrySize: r.entry.size,
        workers: window.workers - before };
    })()`);
    assert.equal(r.skipped, false);
    assert.equal(r.hash, sha(pattern(size)));
    assert.equal(r.entrySize, size);
    assert.ok(r.workers >= 1, "hashing ran in a Worker");
    const hashes = r.progress.filter((p) => p.phase === "hash");
    assert.equal(hashes.at(-1)?.loaded, size);
    assert.equal(hashes.at(-1)?.total, size);
    const uploads = r.progress.filter((p) => p.phase === "upload");
    assert.ok(uploads.length > 0);
    assert.equal(uploads.at(-1)?.loaded, size);
    assert.equal(puts, 1);
  });

  test("skips the upload when the server holds the bytes", async () => {
    const before = puts;
    const r = await page.evaluate<{ skipped: boolean; name: string; hash: string }>(
      `(async () => {
        const r = await window.client.upload(window.make(3000000, "second.bin"));
        return { skipped: r.skipped, name: r.entry.name, hash: r.hash };
      })()`,
    );
    assert.equal(r.skipped, true);
    assert.equal(r.name, "second.bin");
    assert.equal(r.hash, sha(pattern(3_000_000)));
    assert.equal(puts, before);
  });

  test("cancels an upload", async () => {
    const r = await page.evaluate<{
      first: Failure;
      status: string;
      uploadStatus: string;
      aborted: Failure;
    }>(`(async () => {
      const big = (name) => {
        const a = new Uint8Array(64 * 1024 * 1024);
        // Deterministic per-run filler (xorshift32), so each file is new to the
        // server without feeding a CSPRNG into the hash.
        let x = Date.now() | 1;
        for (const ch of name) x = Math.imul(x ^ ch.charCodeAt(0), 2654435761) | 1;
        for (let i = 0; i < 65536; i++) {
          x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
          a[i] = x & 255;
        }
        a[a.length - 1] = name.length;
        return new File([a], name);
      };
      const c1 = new AbortController();
      let first;
      try {
        await window.client.upload(big("cancel-1.bin"), {
          signal: c1.signal,
          onProgress: () => c1.abort(),
        });
      } catch (e) { first = window.describe(e); }
      const c2 = new AbortController();
      const transfer = window.grove.createTransfer(window.client);
      const result = await transfer.upload(big("cancel-2.bin"), {
        signal: c2.signal,
        onProgress: () => c2.abort(),
      });
      const t3 = window.grove.createTransfer(window.client);
      const running = t3.upload(big("cancel-3.bin"));
      t3.cancel();
      await running;
      return { first, status: transfer.getState().status, uploadStatus: t3.getState().status,
        aborted: { name: String(result) } };
    })()`);
    assert.equal(r.first.name, "AbortError");
    assert.equal(r.status, "cancelled");
    assert.equal(r.uploadStatus, "cancelled");
    assert.equal(r.aborted.name, "undefined");
    const listed = await page.evaluate<string[]>(
      "window.client.list({ prefix: 'cancel-' }).then((l) => l.entries.map((e) => e.name))",
    );
    assert.deepEqual(listed, []);
  });

  test("downloads and checks the hash", async () => {
    const size = 3_000_000;
    const ok = await page.evaluate<{ equal: boolean; hash: string; size: number; last: Progress }>(
      `(async () => {
        const progress = [];
        const r = await window.client.download("first.bin", { onProgress: (p) => progress.push(p) });
        const got = new Uint8Array(await r.blob.arrayBuffer());
        let equal = got.length === ${size};
        for (let i = 0; equal && i < got.length; i++) if (got[i] !== ((i * 31 + 7) & 255)) equal = false;
        return { equal, hash: r.hash, size: r.size, last: progress.at(-1) };
      })()`,
    );
    assert.equal(ok.equal, true);
    assert.equal(ok.hash, sha(pattern(size)));
    assert.equal(ok.size, size);
    assert.equal(ok.last.phase, "download");
    assert.equal(ok.last.loaded, size);

    await page.evaluate(`window.client.upload(window.make(${size}, "victim.bin"))`);
    corrupt = "victim.bin";
    try {
      const bad = await failure('window.client.download("victim.bin")');
      assert.equal(bad.isStoreError, true);
      assert.equal(bad.instance, true);
      assert.equal(bad.kind, "hash_mismatch", JSON.stringify(bad));
      assert.equal(bad.details?.expected, sha(pattern(size)));
    } finally {
      corrupt = "";
    }
  });

  test("hashes on the page when a Content-Security-Policy refuses the worker", async () => {
    const size = 3_000_000;
    pages["/csp.html"] = {
      type: "text/html",
      body: html.replace(
        "<script",
        `<meta http-equiv="Content-Security-Policy" content="worker-src 'self'"><script`,
      ),
    };
    const tab = await browser.open(`${server.url}/csp.html`);
    try {
      const r = await tab.evaluate<{
        hash: string;
        uploaded: string;
        skipped: boolean;
        downloaded: string;
        equal: boolean;
      }>(`(async () => {
        const a = new Uint8Array(${size});
        for (let i = 0; i < a.length; i++) a[i] = (i * 31 + 7) & 255;
        const file = new File([a], "csp.bin");
        const hash = await window.grove.hashFile(file);
        const up = await window.client.upload(file);
        const down = await window.client.download("csp.bin");
        const got = new Uint8Array(await down.blob.arrayBuffer());
        return { hash, uploaded: up.hash, skipped: up.skipped, downloaded: down.hash,
          equal: got.length === a.length && got.every((b, i) => b === a[i]) };
      })()`);
      const want = sha(pattern(size));
      assert.equal(r.hash, want);
      assert.equal(r.uploaded, want);
      assert.equal(r.downloaded, want);
      assert.ok(r.equal);
    } finally {
      await tab.close();
    }
  });

  test("raises the server's typed errors", async () => {
    const eve = await failure(
      `window.grove.createFileClient({ baseUrl: "/files", headers: { "x-user": "eve" } }).download("first.bin")`,
    );
    assert.equal(eve.instance, true);
    assert.equal(eve.kind, "forbidden");
    assert.equal(eve.details?.reason, "not_allowed");
    assert.equal(eve.details?.status, 403);

    const missing = await failure('window.client.download("nope.txt")');
    assert.equal(missing.instance, true);
    assert.equal(missing.kind, "not_found");
    assert.equal(missing.details?.status, 404);

    const type = await failure(
      'window.client.upload(window.make(100, "x.bin", "application/octet-stream"), { name: "typed/x.bin" })',
    );
    assert.equal(type.instance, true);
    assert.equal(type.kind, "invalid_input");
    assert.equal(type.details?.reason, "type_not_allowed");
  });

  test("moves a file over 1 GB made in the page", { timeout: 600_000 }, async (t) => {
    const size = GIB + 1;
    const part = pattern(PART);
    const h = createHash("sha256");
    for (let i = 0; i < GIB / PART; i++) h.update(part);
    h.update(Uint8Array.of(42));
    const expected = h.digest("hex");

    const run = (name: string) => `(async () => {
      const part = new Uint8Array(${PART});
      for (let i = 0; i < part.length; i++) part[i] = (i * 31 + 7) & 255;
      const parts = [];
      for (let i = 0; i < ${GIB / PART}; i++) parts.push(part);
      parts.push(new Uint8Array([42]));
      const file = new File(parts, "${name}", { type: "application/octet-stream" });
      const started = performance.now();
      let uploadStart;
      let last;
      let lastHash;
      const r = await window.client.upload(file, { onProgress: (p) => {
        if (p.phase === "upload") { uploadStart ??= performance.now(); last = p; }
        else lastHash = p;
      } });
      const ended = performance.now();
      return { size: file.size, skipped: r.skipped, hash: r.hash, entrySize: r.entry.size,
        lastHash, last, hashMs: Math.round((uploadStart ?? ended) - started),
        uploadMs: Math.round(ended - (uploadStart ?? ended)) };
    })()`;
    type Big = {
      size: number;
      skipped: boolean;
      hash: string;
      entrySize: number;
      lastHash: Progress;
      last?: Progress;
      hashMs: number;
      uploadMs: number;
    };
    const first = await page.evaluate<Big>(run("big.bin"), 580_000);
    assert.equal(first.size, size);
    assert.equal(first.skipped, false);
    assert.equal(first.hash, expected);
    assert.equal(first.entrySize, size);
    assert.equal(first.lastHash.loaded, size);
    assert.equal(first.last?.loaded, size);
    t.diagnostic(
      `1 GB first upload: hash+reuse check ${first.hashMs} ms, upload ${first.uploadMs} ms`,
    );

    const before = puts;
    const second = await page.evaluate<Big>(run("big-again.bin"), 580_000);
    assert.equal(second.skipped, true);
    assert.equal(second.hash, expected);
    assert.equal(second.entrySize, size);
    assert.equal(puts, before);
    t.diagnostic(`1 GB second upload skipped after ${second.hashMs + second.uploadMs} ms`);
  });

  test("the framework wrappers work from their own entry points", async (t) => {
    const app = await bundle(`
      import { createElement as h, useEffect } from "react";
      import { createRoot } from "react-dom/client";
      import { createApp, h as vh } from "vue";
      import { createFileClient as reactClient, useFileTransfer as useRT, useFileListing as useRL } from "./src/react.ts";
      import { createFileClient as vueClient, useFileTransfer as useVT, useFileListing as useVL } from "./src/vue.ts";
      import { createFileClient as svelteClient, fileTransfer, fileListing } from "./src/svelte.ts";

      const file = (name) => new File([new TextEncoder().encode("hello " + name)], name, { type: "text/plain" });
      const names = (entries) => entries.map((e) => e.name);

      window.react = (name) => new Promise((resolve) => {
        const client = reactClient({ baseUrl: "/files" });
        const f = file(name);
        function App() {
          const t = useRT(client);
          const l = useRL(client, { prefix: "fw/" });
          useEffect(() => { void t.upload(f); }, []);
          useEffect(() => { if (t.state.status === "done") void l.refresh(); }, [t.state.status]);
          useEffect(() => {
            if (t.state.status === "error") resolve({ status: String(t.state.error && t.state.error.message), names: [] });
            else if (t.state.status === "done" && names(l.entries).includes(name))
              resolve({ status: t.state.status, names: names(l.entries) });
          });
          return h("div", null, t.state.status);
        }
        createRoot(document.body.appendChild(document.createElement("div"))).render(h(App));
      });

      window.vue = (name) => new Promise((resolve) => {
        const client = vueClient({ baseUrl: "/files" });
        const f = file(name);
        createApp({
          setup() {
            const t = useVT(client);
            const l = useVL(client, { prefix: "fw/" });
            t.upload(f).then(() => l.refresh()).then(() =>
              resolve({ status: t.state.value.status, names: names(l.state.value.entries) }));
            return () => vh("div", t.state.value.status);
          },
        }).mount(document.body.appendChild(document.createElement("div")));
      });

      window.svelte = async (name) => {
        const client = svelteClient({ baseUrl: "/files" });
        const transfer = fileTransfer(client);
        const listing = fileListing(client, { prefix: "fw/" });
        let status;
        let entries = [];
        const stops = [transfer.subscribe((s) => { status = s.status; }),
          listing.subscribe((s) => { entries = s.entries; })];
        await transfer.upload(file(name));
        await listing.refresh();
        stops.forEach((s) => s());
        return { status, names: names(entries) };
      };
    `);
    pages["/fw.js"] = { type: "text/javascript", body: app };
    pages["/fw.html"] = { type: "text/html", body: html.replace("/app.js", "/fw.js") };
    const tab = await browser.open(`${server.url}/fw.html`);
    try {
      for (const name of ["react", "vue", "svelte"]) {
        const r = await tab.evaluate<{ status: string; names: string[] }>(
          `window.${name}("fw/${name}.txt")`,
          60_000,
        );
        assert.equal(r.status, "done", name);
        assert.ok(r.names.includes(`fw/${name}.txt`), `${name} listing: ${r.names}`);
        t.diagnostic(`${name} wrapper uploaded and listed fw/${name}.txt`);
      }
    } finally {
      await tab.close();
    }
  });

  test("states its bundled size", async (t) => {
    const size = async (entry: string, external: string[] = []) => {
      const { bytes, externals, packages } = await bundleEntry(entry, external);
      // Each entry builds for a browser (a `node:` import fails the build) and leaves to the
      // app only its own framework, bundling no other package.
      assert.deepEqual(externals, external, `${entry} imports`);
      assert.deepEqual(packages, [], `${entry} bundles`);
      return { min: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
    };
    const browserSize = await size("src/browser.ts");
    t.diagnostic(
      `src/browser.ts minified ${kB(browserSize.min)} kB, gzipped ${kB(browserSize.gzip)} kB`,
    );
    for (const [entry, external] of [
      ["src/react.ts", ["react"]],
      ["src/vue.ts", ["vue"]],
      ["src/svelte.ts", ["svelte/store"]],
    ] as const) {
      const s = await size(entry, [...external]);
      t.diagnostic(`${entry} minified ${kB(s.min)} kB, gzipped ${kB(s.gzip)} kB`);
    }
    const docs = await readFile(join(root, "docs/reference/browser-client.md"), "utf8");
    const limit = /bundles to at most ([\d.]+) kB/.exec(docs)?.[1];
    assert.ok(
      limit,
      `docs/reference/browser-client.md does not state the bundled size; measured ${kB(browserSize.gzip)} kB gzipped (${kB(browserSize.min)} kB minified)`,
    );
    assert.ok(
      kB(browserSize.gzip) <= Number(limit),
      `${kB(browserSize.gzip)} kB gzipped exceeds the documented ${limit} kB`,
    );
  });
});
