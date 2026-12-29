import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CredentialAnswer } from "../src/blob-store.ts";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import type { IHttpClient } from "@azure/storage-blob";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CEILING, measureRoundTrip, SIZES } from "./helpers/memory.ts";
import { expectedHash as hashOf } from "./helpers/store-fixture.ts";

const uri = "az://account/container/pre";
const key: CredentialAnswer = {
  kind: "accountKey",
  accountKey: Buffer.alloc(32, 42).toString("base64"),
  identity: "alice",
};
const sources = (answer: CredentialAnswer) => [
  {
    name: "test",
    async resolve() {
      return answer;
    },
  },
];
const open = (stub: Awaited<ReturnType<typeof azStub>>, answer: CredentialAnswer = key) =>
  openBlobStore(uri, {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: sources(answer),
  });

test("az sweep honours listing bounds even when the service ignores startFrom", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const files = openFiles(store);
  for (const name of ["abc", "hello"])
    await files.put(Buffer.from(name), { name, expiresAt: new Date(0) });
  stub.state.pageSize = 1;
  const records = recordsOf(store);
  assert.ok(records);
  const checkBounds = async () => {
    for (const options of [{ from: "c" }, { after: "c".repeat(64) }]) {
      const findings = [];
      for await (const finding of files.sweep(options)) findings.push(finding);
      assert.deepEqual(findings, []);
    }
    const page = await records.list("hashes/", { after: "hashes/c" });
    assert.deepEqual(page.keys, []);
  };
  await checkBounds();
  assert.ok(stub.state.startFroms.some((name) => name.endsWith("hashes/c")));
  const send = stub.transport.sendRequest.bind(stub.transport);
  stub.transport.sendRequest = (request) => {
    const url = new URL(request.url);
    url.searchParams.delete("startFrom");
    request.url = url.href;
    return send(request);
  };
  await checkBounds();
});

test("az passes the store suite over the Azure SDK transport", async (t) => {
  const stub = await azStub(t);
  const report = await runStoreSuite({
    adapter: createAzAdapter(stub.transport),
    uri,
    credentialSources: sources(key),
    place: stub.place,
    fetch: stub.fetch,
  });
  assert.equal(report.passed, true, JSON.stringify(report.checks));
  assert.equal(report.checks.find((c) => c.name === "share")?.status, "passed");
  assert.match(stub.state.auth, /^SharedKey account:/);
  assert.ok(stub.state.listPages > 2);
});

async function collectAll<T>(items: AsyncIterable<T>) {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

test("az list and listEntries stream pages as they arrive", async (t) => {
  const stub = await azStub(t);
  stub.state.pageSize = 2;
  const store = await open(stub);
  const sizes = new Map<string, number>();
  for (let i = 0; i < 5; i++) {
    const bytes = new Uint8Array(i + 1).fill(i + 1);
    const hash = hashOf(bytes);
    await stub.place(hash, bytes);
    sizes.set(hash, bytes.length);
  }
  await stub.place("not-a-hash", Uint8Array.of(1));
  assert.deepEqual((await collectAll(store.list!())).sort(), [...sizes.keys()].sort());
  assert.equal(stub.state.listPages, 3);
  stub.state.listPages = 0;
  let firstSeenAtPage = 0;
  const seen = new Map<string, number>();
  for await (const entry of store.listEntries!()) {
    if (!seen.size) firstSeenAtPage = stub.state.listPages;
    assert.match(entry.identity.etag ?? "", /^"0x8D\d+"$/);
    assert.ok(Number.isFinite(entry.identity.modifiedAt));
    seen.set(entry.hash, entry.size ?? -1);
  }
  assert.equal(firstSeenAtPage, 1);
  assert.equal(stub.state.listPages, 3);
  assert.deepEqual(seen, sizes);
});

test("az removeIf keeps a blob rewritten between the check and the delete", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = Uint8Array.of(1, 2, 3);
  const hash = hashOf(bytes);
  await stub.place(hash, bytes);
  const [entry] = await collectAll(store.listEntries!());
  let rewrites = 0;
  stub.state.onDelete = async () => {
    if (rewrites++ === 0) await stub.place(hash, bytes);
  };
  assert.deepEqual(await store.removeIf!(hash, { notWrittenAfter: Number.MAX_VALUE }), {
    status: "kept",
    reason: "changed",
  });
  assert.equal(stub.state.deleteIfMatch, entry?.identity.etag);
  assert.equal(await store.has(hash), true);
});

test("az removeIf reports missing, newer and removed; remove reports whether it deleted", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = Uint8Array.of(9, 9);
  const hash = hashOf(bytes);
  assert.deepEqual(await store.removeIf!(hash, { notWrittenAfter: Number.MAX_VALUE }), {
    status: "kept",
    reason: "missing",
  });
  await stub.place(hash, bytes);
  assert.deepEqual(await store.removeIf!(hash, { notWrittenAfter: 0 }), {
    status: "kept",
    reason: "newer",
  });
  assert.deepEqual(await store.removeIf!(hash, { notWrittenAfter: Number.MAX_VALUE }), {
    status: "removed",
  });
  assert.equal(await store.has(hash), false);
  await stub.place(hash, bytes);
  assert.equal(await store.remove!(hash), true);
  assert.equal(await store.remove!(hash), false);
});

test("az maps a forbidden list to forbidden for the list operation", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  stub.state.forbidden = true;
  await assert.rejects(collectAll(store.list!()), (error: unknown) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, "forbidden");
    assert.equal(error.details?.operation, "list");
    return true;
  });
});

test("az commits only absent keys and leaves an existing object untouched", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  assert.equal((await store.describe()).auth, "accountKey");
  const bytes = Uint8Array.of(1, 2, 3);
  const hash = await store.put(bytes);
  assert.equal(await store.put(bytes), hash);
  assert.equal(stub.state.condition, "*");
  assert.equal(stub.state.commits, 1);
  assert.deepEqual(await store.get(hash), bytes);
});

test("az streams 48 MiB both ways within a 16 MiB in-flight window", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const chunk = Buffer.alloc(256 * 1024, 42);
  const size = 48 * 1024 * 1024;
  const limit = 16 * 1024 * 1024;
  const digest = createHash("sha256");
  for (let n = 0; n < size; n += chunk.length) digest.update(chunk);
  const hash = digest.digest("hex");
  let produced = 0;
  await store.putStream(
    hash,
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced === size) return controller.close();
        produced += chunk.length;
        assert.ok(produced - stub.state.received <= limit);
        controller.enqueue(Buffer.from(chunk));
      },
    }),
    { size },
  );
  assert.equal(stub.state.received, size);
  const reader = (await store.getStream(hash)).getReader();
  let consumed = 0;
  for (;;) {
    const { done, value } = await reader.read();
    assert.ok(stub.state.sent - consumed <= limit);
    if (done) break;
    consumed += value.length;
  }
  assert.equal(consumed, size);
});

test("az sends the SAS and describes the earlier of se and explicit expiry", async (t) => {
  const stub = await azStub(t);
  const token = "?se=2099-01-01T00%3A00%3A00Z&sig=test";
  const store = await open(stub, { kind: "sas", token });
  const hash = await store.put(Uint8Array.of(7));
  assert.deepEqual(await store.get(hash), Uint8Array.of(7));
  assert.equal(stub.state.sig, "test");
  assert.equal(stub.state.auth, "");
  const info = await store.describe();
  assert.equal(info.auth, "sas");
  assert.deepEqual(info.expiresAt, new Date("2099-01-01"));
  const expiresAt = new Date("2098-01-01");
  const earlier = await open(stub, { kind: "sas", token: token.slice(1), expiresAt });
  assert.deepEqual((await earlier.describe()).expiresAt, expiresAt);
});

test("az distinguishes missing, forbidden, expired and absent credentials by operation and identity", async (t) => {
  const stub = await azStub(t);
  const adapter = createAzAdapter(stub.transport);
  const expected = (kind: string, operation: string, identity: string) => (error: unknown) => {
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, kind);
    assert.equal(error.details.store, uri);
    assert.equal(error.details.operation, operation);
    assert.equal(error.details.identity, identity);
    if (kind === "unauthenticated") assert.match(error.message, /accountKey, sas/);
    return true;
  };
  await assert.rejects(
    openBlobStore(uri, { adapters: [adapter] }),
    expected("unauthenticated", "open", "anonymous"),
  );
  await assert.rejects(open(stub, { kind: "bearer", token: "other" }), {
    kind: "credential_failed",
    message: /accountKey, sas/,
  });
  await assert.rejects(
    open(stub, { kind: "sas", token: "sig=test&se=2001-01-01", identity: "bob" }),
    expected("expired", "open", "bob"),
  );
  const store = await open(stub);
  await assert.rejects(store.get("0".repeat(64)), expected("not_found", "get", "alice"));
  stub.state.forbidden = true;
  await assert.rejects(store.has("0".repeat(64)), expected("forbidden", "has", "alice"));
});

test("az round-trips a blob larger than the memory ceiling", async (t) => {
  const store = await open(await azStub(t));
  const dir = await tempDir("az-memory-");
  t.after(() => cleanup(dir));
  assert.ok(SIZES[0] > CEILING);
  const { peak } = await measureRoundTrip(store, SIZES[0], dir);
  assert.ok(peak < CEILING);
});

test("az loads the identity peer only on demand and names its install command when missing", async (t) => {
  const stub = await azStub(t);
  const name = "@azure/identity";
  const version = "^4.14.1";
  const install = `npm install ${name}@${version}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === name)
        throw Object.assign(new Error("Missing peer"), { code: "ERR_MODULE_NOT_FOUND" });
      return next(specifier, context);
    },
  });
  try {
    await open(stub);
    await assert.rejects(open(stub, { kind: "identity" }), {
      kind: "unsupported",
      details: { packages: [{ name, version }], install },
      message: `The az store needs ${name}@${version}. Run ${install}`,
    });
  } finally {
    hooks.deregister();
  }
});

async function azureCli(t: TestContext) {
  const stub = await azStub(t);
  const dir = await tempDir("az-cli");
  const previous = process.env;
  // Windows may spell it Path; keep one.
  const rest = Object.entries(previous).filter(([name]) => name.toUpperCase() !== "PATH");
  process.env = {
    ...Object.fromEntries(rest),
    PATH: dir,
    AZURE_CLIENT_ID: "unrelated-workload",
    AZURE_TOKEN_CREDENTIALS: "AzureCliCredential",
  };
  t.after(async () => {
    process.env = previous;
    await cleanup(dir);
  });
  // The real Azure CLI credential reads a local stand-in for az account get-access-token.
  const expires = Math.floor(Date.now() / 1000) + 3600;
  // Windows runs az.cmd, the others az; both run the same script.
  const script = join(dir, "az.mjs");
  await writeFile(
    script,
    `import { existsSync, writeFileSync } from "node:fs";
if (process.argv.slice(2, 4).join(" ") !== "account get-access-token") process.exit(1);
const marker = import.meta.filename + ".renewed";
const renewed = existsSync(marker);
writeFileSync(marker, "");
const expires_on = renewed ? ${expires + 3600} : ${expires};
console.log(JSON.stringify({ accessToken: renewed ? "second" : "first", expires_on }));
`,
  );
  await writeFile(join(dir, "az.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
  await writeFile(join(dir, "az"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
    mode: 0o755,
  });
  return { stub, expires, dir };
}

for (const step of ["onBlock", "onCommit"] as const) {
  for (const refusals of [1, 2]) {
    test(`az resumable platform renewal at ${step} with ${refusals} refused`, async (t) => {
      const { stub, dir } = await azureCli(t);
      const store = await open(stub, { kind: "identity" });
      const attempts: string[] = [];
      stub.state[step] = (auth) => attempts.push(auth) <= refusals;
      const bytes = Uint8Array.of(1, 2, 3);
      const path = join(dir, "file.bin");
      await writeFile(path, bytes);
      const upload = store.putFile(path, { onResumeToken: () => {} });
      if (refusals === 2) {
        await assert.rejects(upload, { kind: "expired" });
      } else {
        assert.equal(await upload, hashOf(bytes));
        assert.deepEqual([...(await store.get(hashOf(bytes)))], [...bytes]);
      }
      assert.deepEqual(attempts, ["Bearer first", "Bearer second"]);
      assert.equal(stub.state.commits, refusals === 2 ? 0 : 1);
      if (step === "onCommit") assert.equal(stub.state.received, bytes.length);
    });
  }
}

test("az describes the CLI provider without attributing an unrelated client ID", async (t) => {
  const { stub } = await azureCli(t);
  const store = await open(stub, { kind: "identity" });
  assert.equal((await store.describe()).identity, "DefaultAzureCredential");
});

test("az renews a block commit when only AuthenticationErrorDetail signals expiry", async (t) => {
  const { stub } = await azureCli(t);
  const store = await open(stub, { kind: "identity" });
  const attempts: string[] = [];
  stub.state.authenticationErrorDetail = "Lifetime validation failed. The token is expired.";
  stub.state.onCommit = (auth) => attempts.push(auth) === 1;
  const bytes = Uint8Array.of(1, 2, 3);
  const hash = await store.put(bytes);
  assert.deepEqual(attempts, ["Bearer first", "Bearer second"]);
  assert.equal(stub.state.commits, 1);
  assert.deepEqual([...(await store.get(hash))], [...bytes]);
});

test("az DefaultAzureCredential renews a rejected block commit once and describes the renewed identity", async (t) => {
  const { stub, expires, dir } = await azureCli(t);
  const store = await open(stub, { kind: "identity", identity: "workload" });
  assert.deepEqual((await store.describe()).expiresAt, new Date(expires * 1000));
  const attempts: string[] = [];
  stub.state.onCommit = (auth) => attempts.push(auth) === 1;
  const bytes = Uint8Array.of(1, 2, 3);
  const hash = await store.put(bytes);
  assert.deepEqual(attempts, ["Bearer first", "Bearer second"]);
  assert.equal(stub.state.received, 2 * bytes.length);
  assert.equal(stub.state.commits, 1);
  assert.deepEqual([...(await store.get(hash))], [...bytes]);
  const description = await store.describe();
  assert.equal(description.auth, "identity");
  assert.equal(description.identity, "workload");
  assert.deepEqual(description.expiresAt, new Date((expires + 3600) * 1000));
  assert.doesNotMatch(JSON.stringify(description), /first|second/);
  stub.state.onCommit = (auth) => {
    attempts.push(auth);
    return true;
  };
  await assert.rejects(store.put(Uint8Array.of(4)), { kind: "expired", message: /az login/ });
  assert.equal(attempts.length, 4);
  await writeFile(join(dir, "az.mjs"), "process.exit(1);\n");
  await assert.rejects(store.put(Uint8Array.of(5)), { kind: "expired", message: /az login/ });
  assert.equal(attempts.length, 5);
  assert.equal(stub.state.commits, 1);
});

test("az does not send a large blob the container holds", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = new Uint8Array(6 * 1024 * 1024).fill(7);
  const hash = await store.put(bytes);
  const { received } = stub.state;
  assert.equal(await store.put(bytes), hash);
  assert.equal(stub.state.received, received);
  const other = new Blob([new Uint8Array(bytes.length).fill(8)]).stream();
  await assert.rejects(store.putStream(hash, other, { size: bytes.length }), {
    kind: "hash_mismatch",
  });
});

test("az abort during putStream rejects with the reason and commits nothing", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const chunk = Buffer.alloc(1024 * 1024, 7);
  const size = 6 * chunk.length;
  const digest = createHash("sha256");
  for (let n = 0; n < 6; n++) digest.update(chunk);
  const controller = new AbortController();
  let sent = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent === 5) return new Promise(() => {});
      sent++;
      c.enqueue(Buffer.from(chunk));
    },
  });
  const reason = new Error("stop");
  const call = store.putStream(digest.digest("hex"), source, { size, signal: controller.signal });
  while (sent < 5) await new Promise((r) => setTimeout(r, 10));
  controller.abort(reason);
  await assert.rejects(call, (error) => error === reason);
  assert.equal(stub.state.commits, 0);
});

test("az abort during getStream errors the stream with the reason", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = Buffer.alloc(3 * 1024 * 1024, 9);
  const hash = hashOf(bytes);
  await stub.place(hash, bytes);
  const controller = new AbortController();
  const reason = new Error("stop");
  const reader = (await store.getStream(hash, { signal: controller.signal })).getReader();
  await reader.read();
  controller.abort(reason);
  await assert.rejects(
    async () => {
      for (;;) if ((await reader.read()).done) return;
    },
    (error) => error === reason,
  );
});

test("az rejects an already aborted call with the reason", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const reason = new Error("stop");
  const signal = AbortSignal.abort(reason);
  await assert.rejects(store.has("0".repeat(64), { signal }), (error) => error === reason);
  await assert.rejects(store.get("0".repeat(64), { signal }), (error) => error === reason);
  await assert.rejects(store.put(Uint8Array.of(1), { signal }), (error) => error === reason);
});

async function localServer(
  t: TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const openLocal = (endpoint: string, idleTimeoutMs: number) =>
  openBlobStore(uri, {
    adapters: [createAzAdapter(undefined, endpoint)],
    credentialSources: sources(key),
    idleTimeoutMs,
  });

test("az fails a server that never answers as unavailable after the idle timeout", async (t) => {
  const endpoint = await localServer(t, () => {});
  const store = await openLocal(endpoint, 500);
  const hash = "a".repeat(64);
  for (const call of [() => store.has(hash), () => store.get(hash)]) {
    const started = Date.now();
    await assert.rejects(call(), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unavailable");
      assert.equal(error.details.timeoutMs, 500);
      return true;
    });
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  }
});

test("az does not cut off a download that keeps making progress", async (t) => {
  const bytes = Buffer.alloc(14 * 1024, 5);
  const hash = hashOf(bytes);
  const endpoint = await localServer(t, async (req, res) => {
    res.writeHead(200, {
      "content-length": String(bytes.length),
      "content-type": "application/octet-stream",
      etag: '"1"',
    });
    if (req.method === "HEAD") return res.end();
    for (let n = 0; n < bytes.length; n += 1024) {
      res.write(bytes.subarray(n, n + 1024));
      await new Promise((r) => setTimeout(r, 150));
    }
    res.end();
  });
  const store = await openLocal(endpoint, 500);
  const started = Date.now();
  const got = await store.get(hash);
  assert.ok(Date.now() - started > 1500);
  assert.equal(hashOf(got), hash);
});

test("az does not cut off a reader that pauses longer than the idle timeout", async (t) => {
  const bytes = Buffer.alloc(24 * 1024 * 1024, 5);
  const hash = hashOf(bytes);
  const endpoint = await localServer(t, (req, res) => {
    res.writeHead(200, {
      "content-length": String(bytes.length),
      "content-type": "application/octet-stream",
      etag: '"1"',
    });
    if (req.method === "HEAD") return res.end();
    res.end(bytes);
  });
  const store = await openLocal(endpoint, 400);
  const reader = (await store.getStream(hash)).getReader();
  const parts = [(await reader.read()).value as Uint8Array];
  await new Promise((r) => setTimeout(r, 1200));
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  assert.equal(hashOf(Buffer.concat(parts)), hash);
});

test("az maps a body that stalls mid-read to unavailable with the timeout", async (t) => {
  const endpoint = await localServer(t, (req, res) => {
    res.writeHead(200, { "content-length": "4194304", etag: '"1"' });
    if (req.method === "HEAD") return res.end();
    res.write(Buffer.alloc(1024 * 1024, 1));
  });
  const store = await openLocal(endpoint, 400);
  const reader = (await store.getStream("b".repeat(64))).getReader();
  await assert.rejects(
    async () => {
      for (;;) await reader.read();
    },
    (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unavailable");
      assert.equal(error.details.timeoutMs, 400);
      return true;
    },
  );
});

test("az abort that lands after the commit resolves with the hash", async (t) => {
  const bytes = Buffer.alloc(4096, 3);
  const hash = hashOf(bytes);
  const controller = new AbortController();
  let committed = false;
  const endpoint = await localServer(t, (req, res) => {
    if (req.method === "PUT") {
      req.resume();
      req.on("end", () => {
        const commit = req.url?.includes("comp=blocklist");
        if (commit) {
          committed = true;
          controller.abort(new Error("late abort"));
        }
        setTimeout(() => res.writeHead(201, { etag: '"1"' }).end(), commit ? 100 : 0);
      });
      return;
    }
    if (committed) res.writeHead(200, { "content-length": String(bytes.length), etag: '"1"' });
    else res.writeHead(404);
    res.end();
  });
  const store = await openLocal(endpoint, 2000);
  assert.equal(await store.put(bytes, { signal: controller.signal }), hash);
});

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

test("az getRangeUnverified sends only the named range", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  assert.ok(store.getRangeUnverified);
  const bytes = new Uint8Array(1024 * 1024).map((_, i) => (i * 7 + (i >> 8)) % 251);
  const hash = await store.put(bytes);
  stub.state.sent = 0;
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(hash, { offset: 1000, length: 500 })),
    bytes.subarray(1000, 1500),
  );
  assert.equal(stub.state.sent, 500);
  stub.state.sent = 0;
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(hash, { offset: bytes.length - 100 })),
    bytes.subarray(-100),
  );
  assert.equal(stub.state.sent, 100);
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(hash, { offset: bytes.length - 10, length: 500 })),
    bytes.subarray(-10),
  );
  stub.state.sent = 0;
  for (const range of [{ offset: bytes.length }, { offset: bytes.length + 9, length: 4 }])
    assert.deepEqual(await bytesOf(await store.getRangeUnverified(hash, range)), new Uint8Array());
  assert.equal(stub.state.sent, 0);
});

test("az getRangeUnverified reads an empty blob as empty and an absent blob as not_found", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  assert.ok(store.getRangeUnverified);
  const empty = await store.put(new Uint8Array());
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(empty, { offset: 0, length: 5 })),
    new Uint8Array(),
  );
  assert.deepEqual(
    await bytesOf(await store.getRangeUnverified(empty, { offset: 3 })),
    new Uint8Array(),
  );
  const absent = createHash("sha256").update("absent").digest("hex");
  await assert.rejects(store.getRangeUnverified(absent, { offset: 0 }), { kind: "not_found" });
});

test("az stat gives a blob's length and write time without downloading it", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = new Uint8Array(1234).fill(3);
  const before = Date.now() - 2000;
  const hash = await store.put(bytes);
  const sent = stub.state.sent;
  const info = await store.stat(hash);
  assert.equal(info.size, bytes.length);
  assert.ok(info.modifiedAt !== undefined && info.modifiedAt >= before);
  assert.equal(stub.state.sent, sent);
});

test("az stat of an absent blob is not_found", async (t) => {
  const store = await open(await azStub(t));
  await assert.rejects(store.stat("0".repeat(64)), { kind: "not_found" });
});

const shareHash = createHash("sha256")
  .update(Uint8Array.of(7, 8, 9))
  .digest("hex");

test("az share signs a link with the account key that the stub accepts", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  const bytes = Uint8Array.of(7, 8, 9);
  const hash = await store.put(bytes);
  assert.equal(hash, shareHash);
  assert.deepEqual((await store.describe()).operations.share, {
    state: "allowed",
    learnedBy: "credential",
    maxExpiresInS: 604800,
  });
  const before = Date.now();
  const link = await store.share?.(hash, { expiresInS: 3600 });
  assert.ok(link);
  assert.equal(link.expiresInS, 3600);
  assert.equal(link.limitedBy, undefined);
  assert.ok(Math.abs(link.expiresAt.getTime() - (before + 3600_000)) < 5000);
  const url = new URL(link.url);
  assert.equal(url.searchParams.get("sp"), "r");
  assert.equal(url.searchParams.get("se"), link.expiresAt.toISOString().replace(/\.\d+Z$/, "Z"));
  const response = await stub.fetch(link.url);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  url.searchParams.set("sig", `${url.searchParams.get("sig")?.slice(1)}A`);
  assert.equal((await stub.fetch(url)).status, 403);
  await assert.rejects(store.share?.("0".repeat(64), { expiresInS: 60 }) as Promise<unknown>, {
    kind: "not_found",
  });
  await assert.rejects(store.share?.(hash, { expiresInS: 604801 }) as Promise<unknown>, {
    kind: "invalid_input",
  });
});

test("az share shortens a link to the account key answer's expiry", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub, { ...key, expiresAt: new Date(Date.now() + 120_000) });
  const hash = await store.put(Uint8Array.of(7, 8, 9));
  const link = await store.share?.(hash, { expiresInS: 3600 });
  assert.ok(link);
  assert.ok(link.expiresInS <= 120 && link.expiresInS >= 118, String(link.expiresInS));
  assert.equal(link.limitedBy, "credential");
});

test("az share signs with a user delegation key for an identity", async (t) => {
  const { stub } = await azureCli(t);
  const store = await open(stub, { kind: "identity" });
  const bytes = Uint8Array.of(7, 8, 9);
  const hash = await store.put(bytes);
  const link = await store.share?.(hash, { expiresInS: 600 });
  assert.ok(link);
  assert.equal(link.limitedBy, undefined);
  const url = new URL(link.url);
  assert.ok(url.searchParams.get("skoid"));
  assert.equal(stub.state.delegationKeys.length, 1);
  assert.equal(
    new Date(stub.state.delegationKeys[0]?.expiry ?? "").getTime(),
    Math.floor(link.expiresAt.getTime() / 1000) * 1000,
  );
  const response = await stub.fetch(link.url);
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  url.searchParams.set("sig", `${url.searchParams.get("sig")?.slice(1)}A`);
  assert.equal((await stub.fetch(url)).status, 403);
  stub.state.forbidden = true;
  await assert.rejects(store.share?.(hash, { expiresInS: 600 }) as Promise<unknown>, {
    kind: "forbidden",
  });
  assert.equal((await store.describe()).operations.share.state, "denied");
});

test("az share refuses a SAS token and describe reports what the token allows", async (t) => {
  const stub = await azStub(t);
  const token = (sp: string) => `sv=2023-11-03&sr=c&sp=${sp}&se=2099-01-01T00:00:00Z&sig=abc`;
  const store = await open(stub, { kind: "sas", token: token("rcwl") });
  const { operations } = await store.describe();
  assert.deepEqual(
    [operations.share, operations.list, operations.remove].map((o) => [o.state, o.learnedBy]),
    [
      ["denied", "credential"],
      ["allowed", "credential"],
      ["denied", "credential"],
    ],
  );
  const before = stub.state.listPages;
  await assert.rejects(store.share?.(shareHash, { expiresInS: 60 }) as Promise<unknown>, (e) => {
    assert.ok(e instanceof StoreError);
    assert.equal(e.kind, "forbidden");
    assert.deepEqual((e.details as { accepts: string[] }).accepts, ["accountKey", "identity"]);
    return true;
  });
  assert.equal(stub.state.received + stub.state.sent + before, before);
  const bare = await open(stub, {
    kind: "sas",
    token: "sv=2023-11-03&se=2099-01-01T00:00:00Z&sig=abc",
  });
  const unknown = (await bare.describe()).operations;
  assert.equal(unknown.share.state, "denied");
  assert.equal(unknown.list.state, "unknown");
  assert.equal(unknown.remove.state, "unknown");
});

test("az describe reports list and remove as offered on an account key store", async (t) => {
  const stub = await azStub(t);
  const { operations } = await (await open(stub)).describe();
  for (const op of ["list", "remove"] as const) {
    assert.notEqual(operations[op].state, "unsupported");
  }
});

const withEndpoint = (
  endpoint: string,
  httpClient?: IHttpClient,
  base = "az://acct/container/pre",
) =>
  openBlobStore(`${base}?endpoint=${encodeURIComponent(endpoint)}`, {
    adapters: [createAzAdapter(httpClient)],
    credentialSources: sources(key),
  });

const recording = (inner: IHttpClient, strip = "") => {
  const urls: string[] = [];
  const client: IHttpClient = {
    async sendRequest(request) {
      urls.push(request.url);
      const url = new URL(request.url);
      if (strip) url.pathname = url.pathname.slice(strip.length);
      request.url = url.href;
      return inner.sendRequest(request);
    },
  };
  return { urls, client };
};

test("az opens a store on an endpoint with the account in the path and round trips", async (t) => {
  const stub = await azStub(t);
  const { urls, client } = recording(stub.transport, "/devstoreaccount1");
  const store = await withEndpoint("http://127.0.0.1:10000/devstoreaccount1/", client);
  const bytes = Uint8Array.of(4, 5, 6);
  const hash = await store.put(bytes);
  assert.deepEqual(new Uint8Array(await store.get(hash)), bytes);
  assert.ok(urls.length > 0);
  for (const url of urls) {
    assert.ok(url.startsWith("http://127.0.0.1:10000/devstoreaccount1/container/pre/"), url);
  }
});

test("az reaches a local server through the endpoint option alone", async (t) => {
  const seen: string[] = [];
  const server = await localServer(t, (req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(404, { "x-ms-error-code": "BlobNotFound" }).end();
  });
  const store = await withEndpoint(`${server}/devstoreaccount1`);
  assert.equal(await store.has("a".repeat(64)), false);
  assert.ok(seen[0]?.startsWith("/devstoreaccount1/container/pre/sha256/"), seen[0]);
});

test("az builds links on the endpoint of Azure Government, Azure China and a custom domain", async (t) => {
  for (const [endpoint, origin] of [
    ["https://acct.blob.core.usgovcloudapi.net", "https://acct.blob.core.usgovcloudapi.net"],
    ["https://acct.blob.core.chinacloudapi.cn/", "https://acct.blob.core.chinacloudapi.cn"],
    ["https://files.example.com", "https://files.example.com"],
  ] as const) {
    const stub = await azStub(t);
    const { urls, client } = recording(stub.transport);
    const store = await withEndpoint(endpoint, client);
    const hash = await store.put(Uint8Array.of(1, 2));
    assert.ok(
      urls.every((u) => u.startsWith(`${origin}/container/pre/`)),
      urls.join(),
    );
    const link = await store.share?.(hash, { expiresInS: 60 });
    assert.ok(link?.url.startsWith(`${origin}/container/pre/sha256/${hash}?`), link?.url);
  }
});

test("az accepts a plain http endpoint only for a loopback host", async () => {
  for (const ok of [
    "http://localhost:10000/acct",
    "http://LOCALHOST",
    "http://127.0.0.2",
    "http://127.255.0.1:1",
    "http://[::1]:10000/acct",
    "https://example.com",
    "https://10.0.0.1/acct",
  ]) {
    await withEndpoint(ok);
  }
  for (const bad of [
    "http://example.com",
    "http://10.0.0.1",
    "http://127.0.0.1.example.com",
    "http://[::2]",
    "ftp://127.0.0.1",
    "not a url",
  ]) {
    await assert.rejects(withEndpoint(bad), { kind: "invalid_input" }, bad);
  }
  await assert.rejects(withEndpoint("http://example.com"), /loopback/);
});

test("az still opens a store URI with an empty fragment, as 1.x did", async () => {
  await openBlobStore("az://acct/container#", {
    adapters: [createAzAdapter()],
    credentialSources: sources(key),
  });
});

test("az rejects an endpoint with credentials, query or fragment and any other option", async () => {
  for (const bad of [
    "https://u:p@example.com",
    "https://example.com?x=1",
    "https://example.com#f",
    "https://example.com/?",
  ]) {
    await assert.rejects(withEndpoint(bad), { kind: "invalid_input" }, bad);
  }
  await assert.rejects(
    openBlobStore("az://acct/container?region=x", {
      adapters: [createAzAdapter()],
      credentialSources: sources(key),
    }),
    (e) => e instanceof StoreError && e.kind === "invalid_input" && /region/.test(e.message),
  );
  await assert.rejects(
    openBlobStore("az://acct/container?endpoint=https://example.com#f", {
      adapters: [createAzAdapter()],
      credentialSources: sources(key),
    }),
    { kind: "invalid_input" },
  );
});
