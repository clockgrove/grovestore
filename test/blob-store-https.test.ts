import assert from "node:assert/strict";
import { sha256Hex as sha } from "../src/sha256.ts";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { StoreError, StoreRegistry } from "../src/blob-store.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";

const bytes = new TextEncoder().encode("hello blob");
const hash = sha(bytes);

interface Seen {
  method: string;
  url: string;
  headers: Headers;
  redirect?: string;
}

function setup(
  files: Map<string, Uint8Array | number>,
  fail?: Error,
  headers?: Record<string, string>,
) {
  const seen: Seen[] = [];
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    });
    if (fail) throw fail;
    const entry = files.get(new URL(url).pathname);
    if (entry === undefined) return new Response(null, { status: 404 });
    if (typeof entry === "number") return new Response(null, { status: entry });
    return new Response(init?.method === "HEAD" ? null : entry, {
      status: 200,
      headers,
    });
  }) as typeof fetch;
  const registry = new StoreRegistry({ builtIns: false, fetch: stub }).registerAdapter(
    httpsAdapter,
  );
  return { seen, registry };
}

const URI = "https://media.example.test/base/";
const path = `/base/sha256/${hash}`;

const rejects = (p: Promise<unknown>, kind: string) =>
  assert.rejects(p, (e) => e instanceof StoreError && e.kind === kind);

describe("https blob store adapter", () => {
  it("gets <base>/sha256/<hex> with no credential", async () => {
    const { seen, registry } = setup(new Map([[path, bytes]]));
    const store = await registry.open(URI);
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(seen[0]?.method, "GET");
    assert.equal(seen[0]?.url, `https://media.example.test/base/sha256/${hash}`);
    assert.equal(seen[0]?.redirect, "follow");
    assert.equal(seen[0]?.headers.has("authorization"), false);
    assert.equal(seen[0]?.headers.has("cookie"), false);
  });

  it("has uses HEAD", async () => {
    const { seen, registry } = setup(new Map([[path, bytes]]));
    const store = await registry.open(URI);
    assert.equal(await store.has(hash), true);
    assert.equal(seen[0]?.method, "HEAD");
    assert.equal(await store.has(sha(new Uint8Array([1]))), false);
  });

  it("stat reads size and write time from HEAD headers without a GET", async () => {
    const when = "Wed, 21 Oct 2015 07:28:00 GMT";
    const { seen, registry } = setup(new Map([[path, bytes]]), undefined, {
      "content-length": String(bytes.length),
      "last-modified": when,
    });
    const stat = await (await registry.open(URI)).stat(hash);
    assert.equal(stat.size, bytes.length);
    assert.equal(stat.modifiedAt, Date.parse(when));
    assert.deepEqual(
      seen.map((s) => s.method),
      ["HEAD"],
    );
  });

  it("stat omits modifiedAt without Last-Modified", async () => {
    const { registry } = setup(new Map([[path, bytes]]), undefined, { "content-length": "10" });
    const stat = await (await registry.open(URI)).stat(hash);
    assert.equal(stat.size, 10);
    assert.equal(stat.modifiedAt, undefined);
  });

  it("stat of an absent blob is not_found", async () => {
    const { registry } = setup(new Map());
    await rejects((await registry.open(URI)).stat(hash), "not_found");
  });

  it("stat without Content-Length is unsupported and sends no GET", async () => {
    const { seen, registry } = setup(new Map([[path, bytes]]));
    await rejects((await registry.open(URI)).stat(hash), "unsupported");
    assert.equal(
      seen.some((s) => s.method === "GET"),
      false,
    );
  });

  it("rejects wrong bytes as hash_mismatch", async () => {
    const { registry } = setup(new Map([[path, new Uint8Array([9, 9])]]));
    await rejects((await registry.open(URI)).get(hash), "hash_mismatch");
  });

  it("maps statuses", async () => {
    for (const [status, kind] of [
      [404, "not_found"],
      [410, "not_found"],
      [401, "unauthenticated"],
      [403, "forbidden"],
      [500, "unavailable"],
    ] as const) {
      const { registry } = setup(new Map([[path, status]]));
      await rejects((await registry.open(URI)).get(hash), kind);
    }
    const { registry } = setup(new Map([[path, 403]]));
    await rejects((await registry.open(URI)).has(hash), "forbidden");
  });

  it("reports a thrown fetch error as unavailable", async () => {
    const { registry } = setup(new Map(), new TypeError("fetch failed"));
    const store = await registry.open(URI);
    await rejects(store.get(hash), "unavailable");
    await rejects(store.has(hash), "unavailable");
  });

  it("is read only", async () => {
    const { registry } = setup(new Map());
    const store = await registry.open(URI);
    await rejects(store.put(bytes), "unsupported");
    assert.equal(store.list, undefined);
    assert.equal(store.remove, undefined);
    assert.equal(store.share, undefined);
  });

  it("describes itself without a network call", async () => {
    const { seen, registry } = setup(new Map());
    const d = await (await registry.open(URI)).describe();
    assert.equal(d.identity, "anonymous");
    assert.equal(d.auth, "none");
    assert.deepEqual(d.operations.get, { state: "allowed", learnedBy: "adapter" });
    assert.deepEqual(d.operations.has, { state: "allowed", learnedBy: "adapter" });
    assert.equal(d.operations.put.state, "unsupported");
    assert.equal(seen.length, 0);
  });

  it("refuses userinfo, query and fragment", async () => {
    const { registry } = setup(new Map());
    for (const uri of [
      "https://user:pw@media.example.test/base/",
      "https://media.example.test/base/?token=1",
      "https://media.example.test/base/#frag",
    ]) {
      await rejects(registry.open(uri), "invalid_input");
    }
  });
});

describe("https blob store adapter against a real server", () => {
  type Handler = Parameters<typeof createServer>[1];

  async function live(t: TestContext, handler: Handler, idleTimeoutMs: number) {
    const server: Server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const port = (server.address() as AddressInfo).port;
    const local = ((input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      return fetch(`http://127.0.0.1:${port}${u.pathname}`, init);
    }) as typeof fetch;
    const registry = new StoreRegistry({
      builtIns: false,
      fetch: local,
      idleTimeoutMs,
    }).registerAdapter(httpsAdapter);
    return registry.open(URI);
  }

  const silent: Handler = () => {};
  const dribble: Handler = (req, res) => {
    res.writeHead(200);
    let n = 0;
    const timer = setInterval(() => {
      if (n < bytes.length) res.write(bytes.subarray(n, ++n));
      else {
        clearInterval(timer);
        res.end();
      }
    }, 100);
    req.on("close", () => clearInterval(timer));
    res.on("close", () => clearInterval(timer));
  };

  const timedOut = (e: unknown) =>
    e instanceof StoreError && e.kind === "unavailable" && e.details?.timeoutMs === 300;

  it("get fails with unavailable when the server never answers", async (t) => {
    const store = await live(t, silent, 300);
    const started = Date.now();
    await assert.rejects(store.get(hash), timedOut);
    assert.ok(Date.now() - started < 2000);
  });

  it("has fails with unavailable when the server never answers", async (t) => {
    const store = await live(t, silent, 300);
    const started = Date.now();
    await assert.rejects(store.has(hash), timedOut);
    assert.ok(Date.now() - started < 2000);
  });

  it("does not cut off a slow body that keeps making progress", async (t) => {
    const store = await live(t, dribble, 300);
    assert.deepEqual(await store.get(hash), bytes);
  });

  it("rejects a getStream read with the abort reason", async (t) => {
    const store = await live(t, dribble, 5000);
    const reason = new Error("stop");
    const controller = new AbortController();
    const stream = await store.getStream(hash, { signal: controller.signal });
    const reader = stream.getReader();
    await reader.read();
    controller.abort(reason);
    await assert.rejects(reader.read(), (e) => e === reason);
  });

  it("rejects an already-aborted signal with its reason", async (t) => {
    const store = await live(t, dribble, 5000);
    const reason = new Error("early");
    const signal = AbortSignal.abort(reason);
    await assert.rejects(store.get(hash, { signal }), (e) => e === reason);
    await assert.rejects(store.has(hash, { signal }), (e) => e === reason);
  });
});

type Mode = "ranges" | "ignore";

function rangeSetup(blobs: Map<string, Uint8Array>, mode: Mode = "ranges") {
  const requests: { range: string | null; sent: number }[] = [];
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = blobs.get(new URL(String(input)).pathname);
    const range = new Headers(init?.headers).get("range");
    const record = { range, sent: 0 };
    requests.push(record);
    if (!body) return new Response(null, { status: 404 });
    const match = range && /^bytes=(\d+)-(\d*)$/.exec(range);
    if (!match || mode === "ignore") {
      record.sent = body.length;
      return new Response(body, { status: 200 });
    }
    const a = Number(match[1]);
    if (a >= body.length) return new Response(null, { status: 416 });
    const b = Math.min(match[2] === "" ? body.length - 1 : Number(match[2]), body.length - 1);
    record.sent = b - a + 1;
    return new Response(body.slice(a, b + 1), {
      status: 206,
      headers: { "content-range": `bytes ${a}-${b}/${body.length}` },
    });
  }) as typeof fetch;
  const registry = new StoreRegistry({ builtIns: false, fetch: stub }).registerAdapter(
    httpsAdapter,
  );
  return { requests, registry };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const long = new Uint8Array(1000).map((_, i) => (i * 7) % 251);
const longHash = sha(long);
const longPath = `/base/sha256/${longHash}`;

describe("https range reads", () => {
  it("sends a Range header with and without a length, and only the slice crosses", async () => {
    const { requests, registry } = rangeSetup(new Map([[longPath, long]]));
    const store = await registry.open(URI);
    const part = await store.getRangeUnverified?.(longHash, { offset: 100, length: 50 });
    assert.deepEqual(await readAll(part as ReadableStream<Uint8Array>), long.slice(100, 150));
    assert.equal(requests[0]?.range, "bytes=100-149");
    assert.equal(requests[0]?.sent, 50);
    const rest = await store.getRangeUnverified?.(longHash, { offset: 900 });
    assert.deepEqual(await readAll(rest as ReadableStream<Uint8Array>), long.slice(900));
    assert.equal(requests[1]?.range, "bytes=900-");
  });

  it("yields the exact slice when the server ignores Range", async () => {
    const { registry } = rangeSetup(new Map([[longPath, long]]), "ignore");
    const store = await registry.open(URI);
    const part = await store.getRangeUnverified?.(longHash, { offset: 100, length: 50 });
    assert.deepEqual(await readAll(part as ReadableStream<Uint8Array>), long.slice(100, 150));
    const rest = await store.getRangeUnverified?.(longHash, { offset: 990 });
    assert.deepEqual(await readAll(rest as ReadableStream<Uint8Array>), long.slice(990));
  });

  it("yields the bytes to the end for a range past the end", async () => {
    const { registry } = rangeSetup(new Map([[longPath, long]]));
    const store = await registry.open(URI);
    const part = await store.getRangeUnverified?.(longHash, { offset: 990, length: 500 });
    assert.deepEqual(await readAll(part as ReadableStream<Uint8Array>), long.slice(990));
  });

  it("yields nothing for an offset at or past the end and for an empty blob", async () => {
    const empty = new Uint8Array(0);
    const emptyHash = sha(empty);
    for (const mode of ["ranges", "ignore"] as const) {
      const { registry } = rangeSetup(
        new Map([
          [longPath, long],
          [`/base/sha256/${emptyHash}`, empty],
        ]),
        mode,
      );
      const store = await registry.open(URI);
      for (const offset of [1000, 5000]) {
        const s = await store.getRangeUnverified?.(longHash, { offset, length: 10 });
        assert.equal((await readAll(s as ReadableStream<Uint8Array>)).length, 0);
      }
      const e = await store.getRangeUnverified?.(emptyHash, { offset: 0, length: 10 });
      assert.equal((await readAll(e as ReadableStream<Uint8Array>)).length, 0);
    }
  });

  it("answers 416 with an empty stream", async () => {
    const stub = (async () => new Response(null, { status: 416 })) as typeof fetch;
    const registry = new StoreRegistry({ builtIns: false, fetch: stub }).registerAdapter(
      httpsAdapter,
    );
    const store = await registry.open(URI);
    const s = await store.getRangeUnverified?.(longHash, { offset: 3 });
    assert.equal((await readAll(s as ReadableStream<Uint8Array>)).length, 0);
  });

  it("fails not_found for an absent blob", async () => {
    const { registry } = rangeSetup(new Map());
    const store = await registry.open(URI);
    await rejects(
      store.getRangeUnverified?.(longHash, { offset: 0, length: 1 }) as Promise<unknown>,
      "not_found",
    );
  });
});

describe("https getFile resume", () => {
  const cut = 300;

  function flaky(second: (range: string | null) => Response) {
    const ranges: (string | null)[] = [];
    const stub = (async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      ranges.push(range);
      if (ranges.length > 1) return second(range);
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(new TypeError("terminated"));
            sent = true;
            controller.enqueue(long.slice(0, cut));
          },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const registry = new StoreRegistry({ builtIns: false, fetch: stub }).registerAdapter(
      httpsAdapter,
    );
    return { ranges, registry };
  }

  const partial = (range: string | null) => {
    const a = Number(/bytes=(\d+)-/.exec(range ?? "")?.[1]);
    return new Response(long.slice(a), {
      status: 206,
      headers: { "content-range": `bytes ${a}-999/1000` },
    });
  };

  async function target() {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "https-range-"));
    return { dir, path: join(dir, "out") };
  }

  it("resumes with Range from what it has and verifies the whole blob", async () => {
    const { ranges, registry } = flaky(partial);
    const { dir, path: out } = await target();
    try {
      await (await registry.open(URI)).getFile(longHash, out);
      assert.deepEqual(ranges, [null, `bytes=${cut}-`]);
      assert.deepEqual(new Uint8Array(await readFile(out)), long);
      assert.deepEqual(await readdir(dir), ["out"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails hash_mismatch and leaves nothing when the resumed bytes are wrong", async () => {
    const { registry } = flaky((range) => {
      const a = Number(/bytes=(\d+)-/.exec(range ?? "")?.[1]);
      return new Response(new Uint8Array(1000 - a).fill(1), {
        status: 206,
        headers: { "content-range": `bytes ${a}-999/1000` },
      });
    });
    const { dir, path: out } = await target();
    try {
      await rejects((await registry.open(URI)).getFile(longHash, out), "hash_mismatch");
      assert.deepEqual(await readdir(dir), []);
      await assert.rejects(stat(out));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still writes a correct file when the server ignores the resume Range", async () => {
    const { ranges, registry } = flaky(() => new Response(long, { status: 200 }));
    const { dir, path: out } = await target();
    try {
      await (await registry.open(URI)).getFile(longHash, out);
      assert.equal(ranges[1], `bytes=${cut}-`);
      assert.deepEqual(new Uint8Array(await readFile(out)), long);
      assert.deepEqual(await readdir(dir), ["out"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
