import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type StoreAdapter,
  type StoreBackend,
  type StoreEntry,
  StoreError,
  StoreRegistry,
  STORE_ERROR_KINDS,
} from "../src/blob-store.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { runStoreSuite, type StoreSuiteReport, withStoreFaults } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const describeReport = (report: StoreSuiteReport) =>
  report.checks.map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`).join("\n");

const statusOf = (report: StoreSuiteReport, name: string) =>
  report.checks.find((c) => c.name === name)?.status;

test("the store suite passes the file adapter", async (t) => {
  const dir = await tempDir("suite-file");
  try {
    const report = await runStoreSuite({
      adapter: fileAdapter,
      uri: pathToFileURL(dir).href,
      place: async (hash, bytes) => {
        await mkdir(join(dir, "sha256"), { recursive: true });
        await writeFile(join(dir, "sha256", hash), bytes);
      },
    });
    assert.equal(report.passed, true, describeReport(report));
    assert.equal(statusOf(report, "wrong bytes"), "passed");
    assert.equal(statusOf(report, "list"), "passed");
    assert.equal(statusOf(report, "remove"), "passed");
    assert.deepEqual(report.skipped, ["put unsupported", "share", "upload link"]);
    t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
  } finally {
    await cleanup(dir);
  }
});

test("the store suite passes the https adapter against a stubbed server", async (t) => {
  const blobs = new Map<string, Uint8Array>();
  const stub: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const hash = url.pathname.split("/").pop() ?? "";
    const bytes = blobs.get(hash);
    if (!bytes) return new Response("missing", { status: 404 });
    const method = init?.method ?? "GET";
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-length": String(bytes.length) },
      });
    }
    return new Response(bytes, { status: 200 });
  };
  const report = await runStoreSuite({
    adapter: httpsAdapter,
    uri: "https://blobs.example/store",
    fetch: stub,
    place: async (hash, bytes) => {
      blobs.set(hash, bytes);
    },
  });
  assert.equal(report.passed, true, describeReport(report));
  assert.equal(statusOf(report, "put unsupported"), "passed");
  assert.equal(statusOf(report, "wrong bytes"), "passed");
  assert.equal(statusOf(report, "list"), "skipped");
  assert.deepEqual(report.skipped, [
    "list",
    "long list",
    "resume list",
    "remove",
    "share",
    "upload link",
    "put stream",
    "stream mismatch",
    "upload in progress",
    "broken upload",
    "put unhashed",
    "abort put stream",
    "abort list",
  ]);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
});

test("the https suite skips the checks that need seeding when nothing can place bytes", async (t) => {
  const stub: typeof fetch = async () => new Response("missing", { status: 404 });
  const report = await runStoreSuite({
    adapter: httpsAdapter,
    uri: "https://blobs.example/",
    fetch: stub,
  });
  assert.equal(statusOf(report, "wrong bytes"), "skipped");
  assert.equal(statusOf(report, "round trip"), "skipped");
  assert.equal(statusOf(report, "absent"), "passed");
  assert.deepEqual(report.skipped, [
    "round trip",
    "stat",
    "wrong bytes",
    "list",
    "long list",
    "resume list",
    "remove",
    "share",
    "upload link",
    "put stream",
    "stream mismatch",
    "upload in progress",
    "broken upload",
    "put unhashed",
    "get stream",
    "range",
    "files",
    "abort put stream",
    "abort get stream",
    "abort list",
    "abort get file",
  ]);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
});

function memoryShareAdapter(wrongLink: boolean) {
  const blobs = new Map<string, Uint8Array>();
  const adapter: StoreAdapter = {
    scheme: "mem",
    open: () => ({
      async describe() {
        return { identity: "memory", auth: "none" };
      },
      async get(hash) {
        const found = blobs.get(hash);
        if (!found) throw new StoreError("not_found", "absent");
        return found;
      },
      async has(hash) {
        return blobs.has(hash);
      },
      async put(hash, bytes) {
        blobs.set(hash, bytes);
      },
      shareMaxExpiresInS: 3600,
      async share(hash, { expiresInS }) {
        if (!blobs.has(hash)) throw new StoreError("not_found", "absent");
        const target = wrongLink ? ([...blobs.keys()].find((k) => k !== hash) ?? "none") : hash;
        return {
          url: `https://links.test/${target}?e=${expiresInS}`,
          expiresAt: new Date(Date.now() + expiresInS * 1000),
          expiresInS,
        };
      },
    }),
  };
  const serve: typeof fetch = async (input) => {
    const bytes = blobs.get(new URL(String(input)).pathname.slice(1));
    return bytes ? new Response(bytes) : new Response("missing", { status: 404 });
  };
  return { adapter, serve, blobs };
}

test("the store suite checks a store that shares links", async () => {
  const { adapter, serve } = memoryShareAdapter(false);
  const report = await runStoreSuite({ adapter, uri: "mem://x", fetch: serve });
  assert.equal(statusOf(report, "share"), "passed", describeReport(report));
});

test("the store suite fails a share whose link serves other bytes", async () => {
  const { adapter, serve, blobs } = memoryShareAdapter(true);
  const other = new Uint8Array([1, 2, 3]);
  blobs.set("f".repeat(64), other);
  const report = await runStoreSuite({ adapter, uri: "mem://x", fetch: serve });
  assert.equal(statusOf(report, "share"), "failed", describeReport(report));
});

/** A file-backed adapter with one deliberate defect applied to its backend. */
function broken(patch: (backend: StoreBackend) => StoreBackend): StoreAdapter {
  return {
    scheme: fileAdapter.scheme,
    async open(uri, context) {
      return patch(await fileAdapter.open(uri, context));
    },
  };
}

async function suiteOn(adapter: StoreAdapter) {
  const dir = await tempDir("suite-broken");
  try {
    return await runStoreSuite({ adapter, uri: pathToFileURL(dir).href });
  } finally {
    await cleanup(dir);
  }
}

test("the suite checks listEntries and removeIf without plain list or remove", async () => {
  const dir = await tempDir("suite-guarded");
  try {
    for (const defect of ["list", "remove"] as const) {
      const adapter = broken((backend) => {
        delete backend.list;
        delete backend.remove;
        if (defect === "list") {
          backend.listEntries = () => {
            throw new StoreError("unavailable", "broken listEntries");
          };
        } else {
          backend.removeIf = async () => {
            throw new StoreError("unavailable", "broken removeIf");
          };
        }
        return backend;
      });
      const report = await runStoreSuite({
        adapter,
        uri: pathToFileURL(dir).href,
        place: async (hash, bytes) => {
          await mkdir(join(dir, "sha256"), { recursive: true });
          await writeFile(join(dir, "sha256", hash), bytes);
        },
      });
      assert.equal(statusOf(report, defect), "failed", describeReport(report));
    }
  } finally {
    await cleanup(dir);
  }
});

test("a store whose has is always true fails the absent check", async () => {
  const report = await suiteOn(broken((b) => ({ ...b, has: async () => true })));
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "absent"), "failed");
});

test("a store that throws a plain Error for an absent blob fails the absent check", async () => {
  const report = await suiteOn(
    broken((b) => ({
      ...b,
      get: async (hash) => {
        try {
          return await b.get(hash);
        } catch {
          throw new Error("boom");
        }
      },
    })),
  );
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "absent"), "failed");
});

test("a store that returns other bytes on get fails the round trip", async () => {
  const report = await suiteOn(broken((b) => ({ ...b, get: async () => new Uint8Array([1]) })));
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "round trip"), "failed");
});

test("the suite passes an adapter without stat and checks its counted sizes", async () => {
  const { adapter, serve } = memoryShareAdapter(false);
  const report = await runStoreSuite({ adapter, uri: "mem://x", fetch: serve });
  assert.equal(statusOf(report, "stat"), "passed", describeReport(report));
});

test("a store whose stat reports a wrong size fails the stat check", async () => {
  const report = await suiteOn(broken((b) => ({ ...b, stat: async () => ({ size: 999 }) })));
  assert.equal(report.passed, false);
  assert.equal(statusOf(report, "stat"), "failed");
});

test("a store whose stat of an absent blob does not fail not_found fails the stat check", async () => {
  const report = await suiteOn(
    broken((b) => ({
      ...b,
      stat: async (hash) => {
        try {
          return { size: (await b.get(hash)).length };
        } catch {
          throw new StoreError("unavailable", "boom");
        }
      },
    })),
  );
  assert.equal(statusOf(report, "stat"), "failed", describeReport(report));
});

test("a store whose listEntries reports a wrong size fails the stat check", async () => {
  const report = await suiteOn(
    broken((b) => ({
      ...b,
      async *listEntries() {
        for await (const entry of b.listEntries?.() ?? []) yield { ...entry, size: 12345 };
      },
    })),
  );
  assert.equal(statusOf(report, "stat"), "failed", describeReport(report));
});

test("withStoreFaults faults stat under has and passes it through", async () => {
  const wrapped = withStoreFaults(
    broken((b) => ({ ...b, stat: async () => ({ size: 1 }) })),
    (call) => (call.operation === "has" ? "unavailable" : undefined),
  );
  const dir = await tempDir("suite-stat-fault");
  try {
    const registry = new StoreRegistry({ builtIns: false });
    registry.registerAdapter(wrapped);
    const store = await registry.open(pathToFileURL(dir).href);
    await assert.rejects(store.stat("0".repeat(64)), { kind: "unavailable" });
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults forwards write identities and dispatches list and remove faults", async () => {
  const dir = await tempDir("suite-guard");
  try {
    let fault: "list" | "remove" | undefined;
    const adapter = withStoreFaults(fileAdapter, (call) =>
      call.operation === fault ? "forbidden" : undefined,
    );
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open(pathToFileURL(dir).href);
    assert.ok(store.listEntries && store.removeIf);
    const hash = await store.put(new Uint8Array([1]));
    const firstEntry = async (entries: AsyncIterable<StoreEntry>) => {
      for await (const entry of entries) return entry;
    };
    const entry = await firstEntry(store.listEntries());
    assert.equal(entry?.hash, hash);
    fault = "list";
    await assert.rejects(firstEntry(store.listEntries()), { kind: "forbidden" });
    fault = "remove";
    const guard = { unchangedSince: entry.identity };
    await assert.rejects(store.removeIf(hash, guard), { kind: "forbidden" });
    fault = undefined;
    assert.deepEqual(await store.removeIf(hash, guard), { status: "removed" });
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults surfaces every kind as that StoreError through the registry", async () => {
  const dir = await tempDir("suite-faults");
  try {
    const hash = "a".repeat(64);
    for (const kind of STORE_ERROR_KINDS) {
      for (const operation of [
        "open",
        "describe",
        "get",
        "has",
        "put",
        "list",
        "remove",
      ] as const) {
        const adapter = withStoreFaults(fileAdapter, (call) =>
          call.operation === operation ? kind : undefined,
        );
        const registry = new StoreRegistry({ builtIns: false }).registerAdapter(adapter);
        const run = async () => {
          const store = await registry.open(pathToFileURL(dir).href);
          if (operation === "describe") await store.describe();
          if (operation === "get") await store.get(hash);
          if (operation === "has") await store.has(hash);
          if (operation === "put") await store.put(new Uint8Array([1]));
          if (operation === "list") for await (const _ of store.list?.() ?? []) void _;
          if (operation === "remove") await store.remove?.(hash);
        };
        await assert.rejects(run, (error) => {
          assert.ok(error instanceof StoreError);
          assert.equal(error.kind, kind, `${kind} on ${operation}`);
          return true;
        });
      }
    }
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults reports the injected call and leaves missing methods absent", async () => {
  const dir = await tempDir("suite-faults-shape");
  try {
    const seen: string[] = [];
    const adapter = withStoreFaults(httpsAdapter, (call) => {
      seen.push(call.operation);
      return call.operation === "has" ? "forbidden" : undefined;
    });
    const registry = new StoreRegistry({ builtIns: false, fetch: async () => new Response("") });
    const store = await registry.registerAdapter(adapter).open("https://x.example/");
    assert.equal(store.list, undefined);
    assert.equal(store.remove, undefined);
    await assert.rejects(store.has("b".repeat(64)), (error) => {
      assert.ok(error instanceof StoreError);
      assert.deepEqual(error.details, { injected: true, operation: "has" });
      assert.equal(error.message, "Injected forbidden fault on has");
      return true;
    });
    assert.deepEqual(seen, ["open", "has"]);
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults turns hash_mismatch on get into altered bytes, empty ones too", async () => {
  const dir = await tempDir("suite-faults-bytes");
  try {
    const adapter = withStoreFaults(fileAdapter, (call) =>
      call.operation === "get" ? "hash_mismatch" : undefined,
    );
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open(pathToFileURL(dir).href);
    for (const bytes of [new Uint8Array([1, 2, 3]), new Uint8Array()]) {
      const hash = await new StoreRegistry({ builtIns: false })
        .registerAdapter(fileAdapter)
        .open(pathToFileURL(dir).href)
        .then((plain) => plain.put(bytes));
      await assert.rejects(store.get(hash), (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, "hash_mismatch");
        return true;
      });
    }
  } finally {
    await cleanup(dir);
  }
});

test("withStoreFaults reaches store.blob reads, puts of each source and a readonly view", async () => {
  const dir = await tempDir("suite-faults-handle");
  try {
    let fault: (typeof STORE_ERROR_KINDS)[number] | undefined;
    let on: string | undefined;
    const adapter = withStoreFaults(fileAdapter, (call) =>
      call.operation === on ? fault : undefined,
    );
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(adapter)
      .open(pathToFileURL(dir).href);
    const hash = await store.put('{"a":1}');

    on = "get";
    fault = "unavailable";
    await assert.rejects(store.blob(hash).text(), { kind: "unavailable" });
    await assert.rejects(store.readonly().blob(hash).text(), { kind: "unavailable" });
    fault = "hash_mismatch";
    await assert.rejects(store.blob(hash).json(), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "hash_mismatch");
      return true;
    });
    await assert.rejects(store.readonly().blob(hash).bytes(), { kind: "hash_mismatch" });

    on = "put";
    fault = "forbidden";
    const sources = [
      "text",
      new Blob(["blob"]),
      new Blob(["stream"]).stream() as ReadableStream<Uint8Array>,
    ];
    for (const source of sources) await assert.rejects(store.put(source), { kind: "forbidden" });

    on = undefined;
    assert.equal(await store.blob(hash).text(), '{"a":1}');
  } finally {
    await cleanup(dir);
  }
});

test("the suite names the check that catches each unsafe adapter", async () => {
  const raw = (dir: string) => join(dir, "sha256");
  const defects: [string, string, (backend: StoreBackend, dir: string) => StoreBackend][] = [
    [
      "publishes a partial upload",
      "upload in progress",
      (backend, dir) => ({
        ...backend,
        async putStream(hash, source, options) {
          await mkdir(raw(dir), { recursive: true });
          await writeFile(join(raw(dir), hash), "partial");
          await backend.putStream?.(hash, source, options);
        },
      }),
    ],
    [
      "leaves what a broken source sent",
      "broken upload",
      (backend, dir) => ({
        ...backend,
        async putStream(hash, source, options) {
          try {
            await backend.putStream?.(hash, source, options);
          } catch (error) {
            await writeFile(join(raw(dir), hash), "partial");
            throw error;
          }
        },
      }),
    ],
    [
      "drops large blobs",
      "upload in progress",
      (backend) => ({
        ...backend,
        async putStream(hash, source, options) {
          await backend.putStream?.(hash, source, options);
          if (options.size > 2 * 1024 * 1024) await backend.remove?.(hash);
        },
      }),
    ],
    [
      "lists one page",
      "long list",
      (backend) => ({
        ...backend,
        async *list() {
          let count = 0;
          for await (const hash of backend.list?.() ?? []) if (count++ < 1000) yield hash;
        },
      }),
    ],
    [
      "ignores unchangedSince",
      "remove",
      (backend) => ({
        ...backend,
        async removeIf(hash, condition) {
          const guard =
            "unchangedSince" in condition ? { notWrittenAfter: Number.MAX_VALUE } : condition;
          return (await backend.removeIf?.(hash, guard)) ?? { status: "kept", reason: "missing" };
        },
      }),
    ],
  ];
  await Promise.all(
    defects.map(async ([what, check, patch]) => {
      const dir = await tempDir("suite-unsafe");
      try {
        const report = await runStoreSuite({
          adapter: broken((backend) => patch(backend, dir)),
          uri: pathToFileURL(dir).href,
        });
        assert.equal(statusOf(report, check), "failed", `${what}\n${describeReport(report)}`);
      } finally {
        await cleanup(dir);
      }
    }),
  );
});

test("the suite removes what it stored", async () => {
  const dir = await tempDir("suite-clears");
  try {
    const report = await runStoreSuite({ adapter: fileAdapter, uri: pathToFileURL(dir).href });
    assert.equal(report.passed, true, describeReport(report));
    assert.deepEqual(await readdir(join(dir, "sha256")), []);
  } finally {
    await cleanup(dir);
  }
});
