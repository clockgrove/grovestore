import { inspect } from "node:util";
import assert from "node:assert/strict";
import { sha256Hex as sha } from "../src/sha256.ts";
import { describe, it } from "node:test";
import {
  bytesStream,
  type CredentialAnswer,
  type CredentialSource,
  openBlobStore,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";

const bytesOf = (text: string) => new TextEncoder().encode(text);

interface MemOptions {
  full?: boolean;
  puts?: boolean;
  corrupt?: boolean;
  throwPlain?: boolean;
  data?: Map<string, Uint8Array>;
}

function memBackend(options: MemOptions = {}): StoreBackend {
  const data = options.data ?? new Map<string, Uint8Array>();
  const backend: StoreBackend = {
    async describe() {
      return { identity: "tester", auth: "none" };
    },
    async get(hash) {
      if (options.throwPlain) throw new Error("disk on fire");
      const found = data.get(hash);
      if (!found) throw new StoreError("not_found", "absent", { details: { hash } });
      return options.corrupt ? bytesOf("tampered") : found;
    },
    async has(hash) {
      return data.has(hash);
    },
  };
  if (options.puts !== false) {
    backend.put = async (hash, bytes) => {
      data.set(hash, bytes);
    };
  }
  if (options.full) {
    backend.list = async function* () {
      yield* data.keys();
    };
    backend.remove = async (hash) => data.delete(hash);
    backend.share = async (hash, o) => ({
      url: `mem://share/${hash}?e=${o.expiresInS}`,
      expiresAt: new Date(0),
      expiresInS: o.expiresInS,
    });
  }
  return backend;
}

const memAdapter = (options?: MemOptions): StoreAdapter => ({
  scheme: "mem",
  open: () => memBackend(options),
});

const registryWith = (adapter: StoreAdapter) =>
  new StoreRegistry({ builtIns: false }).registerAdapter(adapter);

const rejectsKind = (promise: Promise<unknown>, kind: string) =>
  assert.rejects(promise, (e: unknown) => e instanceof StoreError && e.kind === kind);

describe("blob store", () => {
  it("round-trips put, get and has, and put is idempotent", async () => {
    const store = await registryWith(memAdapter()).open("mem://x");
    const bytes = bytesOf("hello");
    const hash = await store.put(bytes);
    assert.equal(hash, sha(bytes));
    assert.equal(await store.put(bytes), hash);
    assert.equal(await store.has(hash), true);
    assert.deepEqual(await store.get(hash), bytes);
    assert.equal(await store.has(sha(bytesOf("other"))), false);
  });

  it("stat returns what the backend reports without reading the blob", async () => {
    const hash = sha(bytesOf("hello"));
    const calls: string[] = [];
    const backend = memBackend();
    backend.stat = async () => ({ size: 5, modifiedAt: 1700000000000 });
    backend.get = async () => {
      calls.push("get");
      return bytesOf("hello");
    };
    backend.getStream = async () => {
      calls.push("getStream");
      return bytesStream(bytesOf("hello"));
    };
    const store = await registryWith({ scheme: "mem", open: () => backend }).open("mem://x");
    assert.deepEqual(await store.stat(hash), { size: 5, modifiedAt: 1700000000000 });
    assert.deepEqual(calls, []);
  });

  it("stat counts the bytes of a backend without stat and reports no write time", async () => {
    const store = await registryWith(memAdapter()).open("mem://x");
    const hash = await store.put(bytesOf("hello"));
    assert.deepEqual(await store.stat(hash), { size: 5 });
    await rejectsKind(store.stat(sha(bytesOf("nope"))), "not_found");
  });

  it("stat refuses an invalid hash", async () => {
    const store = await registryWith(memAdapter()).open("mem://x");
    await rejectsKind(store.stat("abc"), "invalid_input");
  });

  it("stat fails hash_mismatch when a backend without stat holds other bytes", async () => {
    const data = new Map<string, Uint8Array>();
    const hash = sha(bytesOf("real"));
    data.set(hash, bytesOf("real"));
    const store = await registryWith(memAdapter({ corrupt: true, data })).open("mem://x");
    await rejectsKind(store.stat(hash), "hash_mismatch");
  });

  it("stat fails unavailable when the backend reports a bad size or write time", async () => {
    const hash = sha(bytesOf("hello"));
    const bad = [
      { size: -1 },
      { size: 1.5 },
      { size: Number.NaN },
      { size: 5, modifiedAt: Number.NaN },
    ];
    for (const reported of bad) {
      const backend = memBackend();
      backend.stat = async () => reported;
      const store = await registryWith({ scheme: "mem", open: () => backend }).open("mem://x");
      await rejectsKind(store.stat(hash), "unavailable");
    }
  });

  it("stat wraps a failure that is not a StoreError as unavailable", async () => {
    const backend = memBackend();
    backend.stat = async () => {
      throw new Error("disk on fire");
    };
    const store = await registryWith({ scheme: "mem", open: () => backend }).open("mem://x");
    await rejectsKind(store.stat(sha(bytesOf("hello"))), "unavailable");
  });

  it("opens through openBlobStore with given adapters", async () => {
    const store = await openBlobStore("mem://x", { adapters: [memAdapter()] });
    assert.equal(await store.has(sha(bytesOf("a"))), false);
  });

  it("refuses an invalid hash before reaching the backend", async () => {
    const store = await registryWith(memAdapter({ full: true })).open("mem://x");
    for (const bad of ["abc", "A".repeat(64), "../etc/passwd"]) {
      await rejectsKind(store.get(bad), "invalid_input");
      await rejectsKind(store.has(bad), "invalid_input");
      await rejectsKind(store.remove?.(bad) as Promise<unknown>, "invalid_input");
      await rejectsKind(store.share?.(bad, { expiresInS: 5 }) as Promise<unknown>, "invalid_input");
    }
  });

  it("reports not_found from the backend for an absent hash", async () => {
    const store = await registryWith(memAdapter()).open("mem://x");
    await rejectsKind(store.get(sha(bytesOf("nope"))), "not_found");
  });

  it("refuses bytes that do not match the hash and returns nothing", async () => {
    const data = new Map<string, Uint8Array>();
    const hash = sha(bytesOf("real"));
    data.set(hash, bytesOf("real"));
    const store = await registryWith(memAdapter({ corrupt: true, data })).open("mem://x");
    await assert.rejects(store.get(hash), (e: unknown) => {
      assert.ok(e instanceof StoreError);
      assert.equal(e.kind, "hash_mismatch");
      assert.equal(e.details.hash, hash);
      assert.equal(e.details.actual, sha(bytesOf("tampered")));
      return true;
    });
  });

  it("refuses an unknown scheme naming the registered schemes", async () => {
    const registry = registryWith(memAdapter()).registerAdapter({
      scheme: "alt",
      open: () => memBackend(),
    });
    await assert.rejects(registry.open("nope://x"), (e: unknown) => {
      assert.ok(e instanceof StoreError);
      assert.equal(e.kind, "unknown_scheme");
      assert.match(e.message, /alt, mem/);
      assert.deepEqual(e.details.schemes, ["alt", "mem"]);
      return true;
    });
  });

  it("ships seven adapters, and names them when refusing a scheme", async () => {
    assert.deepEqual(new StoreRegistry().schemes(), [
      "az",
      "file",
      "gs",
      "https",
      "memory",
      "s3",
      "vercel-blob",
    ]);
    await assert.rejects(openBlobStore("nowhere://bucket/prefix"), (e: unknown) => {
      assert.ok(e instanceof StoreError);
      assert.equal(e.kind, "unknown_scheme");
      assert.equal(
        e.message,
        'No store adapter serves "nowhere"; available schemes: az, file, gs, https, memory, s3, vercel-blob',
      );
      assert.deepEqual(e.details.schemes, [
        "az",
        "file",
        "gs",
        "https",
        "memory",
        "s3",
        "vercel-blob",
      ]);
      return true;
    });
  });

  it("refuses an unparsable URI", async () => {
    await rejectsKind(registryWith(memAdapter()).open("not a uri"), "invalid_input");
  });

  it("refuses put when the backend has none", async () => {
    const store = await registryWith(memAdapter({ puts: false })).open("mem://x");
    await rejectsKind(store.put(bytesOf("a")), "unsupported");
  });

  it("offers list, remove and share only when the backend has them", async () => {
    const plain = await registryWith(memAdapter()).open("mem://x");
    assert.equal(plain.list, undefined);
    assert.equal(plain.remove, undefined);
    assert.equal(plain.share, undefined);

    const full = await registryWith(memAdapter({ full: true })).open("mem://x");
    const hash = await full.put(bytesOf("a"));
    const listed: string[] = [];
    for await (const h of full.list?.() ?? []) listed.push(h);
    assert.deepEqual(listed, [hash]);
    assert.equal((await full.share?.(hash, { expiresInS: 5 }))?.url, `mem://share/${hash}?e=5`);
    assert.equal(await full.remove?.(hash), true);
    assert.equal(await full.remove?.(hash), false);
  });

  it("describes identity, auth and operation states, stripping credentials", async () => {
    const adapter: StoreAdapter = {
      scheme: "mem",
      open: () => ({
        ...memBackend({ full: true, puts: false }),
        async describe() {
          return {
            identity: "alice",
            auth: "basic",
            operations: { get: { state: "allowed", learnedBy: "credential" } },
          };
        },
      }),
    };
    const store = await registryWith(adapter).open("mem://user:secret@host/path");
    assert.equal(store.uri, "mem://host/path");
    const d = await store.describe();
    assert.equal(d.uri, "mem://host/path");
    assert.equal(d.scheme, "mem");
    assert.equal(d.identity, "alice");
    assert.equal(d.auth, "basic");
    assert.deepEqual(d.operations.get, { state: "allowed", learnedBy: "credential" });
    assert.deepEqual(d.operations.put, { state: "unsupported", learnedBy: "adapter" });
    assert.deepEqual(d.operations.has, { state: "unknown", learnedBy: "adapter" });
    assert.deepEqual(d.operations.share, { state: "unknown", learnedBy: "adapter" });
  });

  it("validates share options and the backend's longest link before the backend runs", async () => {
    let calls = 0;
    const link = { url: "https://links.test/x", expiresAt: new Date(1), expiresInS: 60 };
    const adapter: StoreAdapter = {
      scheme: "mem",
      open: () => ({
        ...memBackend(),
        shareMaxExpiresInS: 3600,
        async share() {
          calls++;
          return link;
        },
      }),
    };
    const store = await registryWith(adapter).open("mem://x");
    const hash = sha(bytesOf("a"));
    assert.deepEqual((await store.describe()).operations.share, {
      state: "unknown",
      learnedBy: "adapter",
      maxExpiresInS: 3600,
    });
    for (const bad of [3601, 0, -1, 1.5]) {
      await rejectsKind(
        store.share?.(hash, { expiresInS: bad }) as Promise<unknown>,
        "invalid_input",
      );
    }
    await rejectsKind(store.share?.(hash, undefined as never) as Promise<unknown>, "invalid_input");
    assert.equal(calls, 0);
    assert.equal(await store.share?.(hash, { expiresInS: 60 }), link);
    assert.equal(calls, 1);
    const after = (await store.describe()).operations.share;
    assert.equal(after.state, "allowed");
    assert.equal(after.maxExpiresInS, 3600);
  });

  it("describes missing optional operations as unsupported", async () => {
    const d = await (await registryWith(memAdapter()).open("mem://x")).describe();
    for (const op of ["list", "remove", "share"] as const) {
      assert.deepEqual(d.operations[op], { state: "unsupported", learnedBy: "adapter" });
    }
  });

  it("wraps a plain backend error as unavailable with its cause", async () => {
    const store = await registryWith(memAdapter({ throwPlain: true })).open("mem://x");
    await assert.rejects(store.get(sha(bytesOf("a"))), (e: unknown) => {
      assert.ok(e instanceof StoreError);
      assert.equal(e.kind, "unavailable");
      assert.ok(e.cause instanceof Error);
      assert.equal(e.cause.message, "disk on fire");
      return true;
    });
  });

  it("wraps a plain error thrown while opening", async () => {
    const registry = registryWith({
      scheme: "mem",
      open: () => {
        throw new Error("boom");
      },
    });
    await rejectsKind(registry.open("mem://x"), "unavailable");
  });

  it("registerAdapter replaces an adapter of the same scheme", async () => {
    const first = new Map<string, Uint8Array>();
    const registry = registryWith(memAdapter({ data: first }));
    registry.registerAdapter(memAdapter());
    assert.deepEqual(registry.schemes(), ["mem"]);
    const store = await registry.open("mem://x");
    await store.put(bytesOf("a"));
    assert.equal(first.size, 0);
  });
});

describe("credential sources", () => {
  const asking = (accepts: ("bearer" | "basic" | "key")[], out: { answer?: unknown }) =>
    ({
      scheme: "mem",
      open: async (_uri, context) => {
        out.answer = await context.credential({ accepts, operations: ["get"] });
        return memBackend();
      },
    }) satisfies StoreAdapter;

  const source = (
    name: string,
    resolve: CredentialSource["resolve"],
    seen: string[] = [],
  ): CredentialSource => ({
    name,
    resolve: async (request) => {
      seen.push(name);
      return resolve(request);
    },
  });
  const bearer: CredentialAnswer = { kind: "bearer", token: "t" };

  it("asks sources in order, the first answer wins, undefined falls through", async () => {
    const seen: string[] = [];
    const out: { answer?: unknown } = {};
    const registry = registryWith(asking(["bearer"], out))
      .registerCredentialSource(source("none", async () => undefined, seen))
      .registerCredentialSource(source("one", async () => bearer, seen))
      .registerCredentialSource(source("two", async () => ({ kind: "bearer", token: "x" }), seen));
    await registry.open("mem://user:pw@host/p");
    assert.deepEqual(seen, ["none", "one"]);
    assert.deepEqual(out.answer, bearer);
  });

  it("passes the scheme and the URI without credentials to sources", async () => {
    let got: unknown;
    const registry = registryWith(asking(["bearer"], {})).registerCredentialSource(
      source("s", async (request) => {
        got = request;
        return undefined;
      }),
    );
    await registry.open("mem://user:pw@host/p");
    assert.deepEqual(got, {
      scheme: "mem",
      uri: "mem://host/p",
      accepts: ["bearer"],
      operations: ["get"],
    });
  });

  it("yields undefined when no source answers", async () => {
    const out: { answer?: unknown } = { answer: "unset" };
    await registryWith(asking(["bearer"], out)).open("mem://x");
    assert.equal(out.answer, undefined);
  });

  it("refuses an answer of a kind the adapter does not accept", async () => {
    const registry = registryWith(asking(["basic"], {})).registerCredentialSource(
      source("s", async () => bearer),
    );
    await rejectsKind(registry.open("mem://x"), "credential_failed");
  });

  it("turns a plain error from a source into credential_failed with its cause", async () => {
    const registry = registryWith(asking(["bearer"], {})).registerCredentialSource(
      source("s", async () => {
        throw new Error("vault down");
      }),
    );
    await assert.rejects(registry.open("mem://x"), (e: unknown) => {
      assert.ok(e instanceof StoreError);
      assert.equal(e.kind, "credential_failed");
      assert.ok(e.cause instanceof Error);
      return true;
    });
  });

  it("passes a StoreError from a source through and stops", async () => {
    const seen: string[] = [];
    const registry = registryWith(asking(["bearer"], {}))
      .registerCredentialSource(
        source(
          "a",
          async () => {
            throw new StoreError("forbidden", "no");
          },
          seen,
        ),
      )
      .registerCredentialSource(source("b", async () => bearer, seen));
    await rejectsKind(registry.open("mem://x"), "forbidden");
    assert.deepEqual(seen, ["a"]);
  });

  it("openBlobStore takes credential sources", async () => {
    const out: { answer?: unknown } = {};
    await openBlobStore("mem://x", {
      adapters: [asking(["bearer"], out)],
      credentialSources: [source("s", async () => bearer)],
    });
    assert.deepEqual(out.answer, bearer);
  });
});

it("a store URI that cannot be parsed is not repeated in the error, as it may hold a key", async () => {
  const error = await openBlobStore("s3://ID:first/secondSECRET@bucket/x").catch((e: unknown) => e);
  assert.ok(error instanceof StoreError && error.kind === "invalid_input");
  assert.deepEqual(error.details, { scheme: "s3" });
  assert.doesNotMatch(inspect(error, { depth: null }), /secondSECRET/);
});
