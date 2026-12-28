import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { type TestContext, test } from "node:test";
import { type CredentialAnswer, openBlobStore, StoreError } from "../src/blob-store.ts";
import { vercelBlobAdapter } from "../src/blob-store-vercel.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { recordsOf } from "../src/blob-store-core.ts";
import { openFiles } from "../src/blob-store-files.ts";
import { redact } from "../src/cli-common.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { assertFlatMemory, MiB, measureRoundTrip, SIZES } from "./helpers/memory.ts";
import { vercelStub } from "./helpers/vercel-stub.ts";

const uri = "vercel-blob://abc123/media";
const source = (answer: CredentialAnswer | undefined) => ({
  name: "vercel",
  async resolve() {
    return answer;
  },
});
const bearer = (token: string) => [source({ kind: "bearer", token })];

test("vercel-blob passes the store suite through the SDK and a stubbed transport", async (t) => {
  const stub = await vercelStub(t);
  const report = await runStoreSuite({
    adapter: vercelBlobAdapter,
    uri,
    place: stub.place,
    credentialSources: bearer(stub.token),
  });
  assert.deepEqual(
    report.checks.filter((check) => check.status === "failed"),
    [],
  );
  assert.equal(report.passed, true);
  assert.deepEqual(report.skipped, ["put unsupported", "resume list", "share", "upload link"]);
  assert.ok(stub.stats.writes > 0);
});

test("vercel-blob opens from the default registry and round-trips a put", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });
  const bytes = Buffer.from("round trip");
  const hash = await store.put(bytes);
  assert.equal(hash, sha256Hex(bytes));
  assert.deepEqual(stub.held(), [stub.pathOf(hash)]);
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
  assert.equal(await store.has(hash), true);
});

test("vercel-blob lists in several pages", async (t) => {
  const stub = await vercelStub(t);
  stub.knobs.pageSize = 2;
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });
  const hashes: string[] = [];
  for (let i = 0; i < 5; i++) hashes.push(await store.put(Buffer.from(`blob ${i}`)));
  const listed: string[] = [];
  for await (const hash of store.list?.() ?? []) listed.push(hash);
  assert.deepEqual(listed.sort(), hashes.sort());
  assert.ok(stub.stats.pages >= 3);
});

test("vercel-blob routes reads by access and keeps blobs under the prefix", async (t) => {
  const stub = await vercelStub(t, { prefix: "a/b", access: "public" });
  const store = await openBlobStore("vercel-blob://abc123/a/b?access=public", {
    credentialSources: bearer(stub.token),
  });
  const hash = await store.put(Buffer.from("public bytes"));
  assert.deepEqual(stub.held(), [`a/b/sha256/${hash}`]);
  await store.get(hash);
  const reads = stub.requests.filter((request) =>
    new URL(request.url).hostname.endsWith(".blob.vercel-storage.com"),
  );
  assert.ok(reads.length > 0);
  for (const { url } of reads) {
    assert.equal(new URL(url).hostname, "abc123.public.blob.vercel-storage.com", url);
  }
});

test("vercel-blob reads a range and an empty range past the end", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });
  const hash = await store.put(Buffer.from("0123456789"));
  const part = await store.getRangeUnverified?.(hash, { offset: 2, length: 3 });
  assert.equal(await new Response(part as ReadableStream).text(), "234");
  const past = await store.getRangeUnverified?.(hash, { offset: 20, length: 3 });
  assert.equal((await new Response(past as ReadableStream).arrayBuffer()).byteLength, 0);
});

test("vercel-blob never shows an upload whose bytes are not the hash", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });
  const hash = sha256Hex(Buffer.from("expected"));
  await assert.rejects(store.putStream(hash, new Blob(["other bytes"]).stream(), { size: 11 }));
  assert.equal(await store.has(hash), false);
  assert.deepEqual(stub.held(), []);
});

/** A stream of `chunks` of 1 MiB, then `ending`: an error, or never ending. */
function chunked(chunks: number, ending: "error" | "hang", onChunk?: (n: number) => void) {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent < chunks) {
        sent++;
        onChunk?.(sent);
        controller.enqueue(new Uint8Array(MiB).fill(7));
      } else if (ending === "error") {
        controller.error(new Error("source failed"));
      } else {
        await new Promise(() => {});
      }
    },
  });
}

test("vercel-blob never shows an upload whose source fails in one request or in parts", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });
  const hash = "a".repeat(64);
  await assert.rejects(store.putStream(hash, chunked(3, "error"), { size: 8 * MiB }));
  assert.equal(await store.has(hash), false);
  assert.deepEqual(stub.held(), []);

  const big = "b".repeat(64);
  await assert.rejects(store.putStream(big, chunked(20, "error"), { size: 101 * MiB }));
  assert.equal(await store.has(big), false);
  assert.deepEqual(stub.held(), []);
  assert.equal(stub.stats.completed, 0);
  assert.ok(stub.stats.parts >= 1);
});

test("vercel-blob never shows an upload that was aborted in one request or in parts", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });

  const hash = "c".repeat(64);
  const one = new AbortController();
  const first = store.putStream(
    hash,
    chunked(3, "hang", (n) => n === 3 && setTimeout(() => one.abort(new Error("stop")), 20)),
    { size: 8 * MiB, signal: one.signal },
  );
  await assert.rejects(first);
  assert.equal(await store.has(hash), false);
  assert.deepEqual(stub.held(), []);

  const big = "d".repeat(64);
  const many = new AbortController();
  const second = store.putStream(
    big,
    chunked(20, "hang", (n) => n === 20 && setTimeout(() => many.abort(new Error("stop")), 50)),
    { size: 101 * MiB, signal: many.signal },
  );
  await assert.rejects(second);
  assert.equal(await store.has(big), false);
  assert.deepEqual(stub.held(), []);
  assert.equal(stub.stats.completed, 0);
  assert.ok(stub.stats.parts >= 1);
});

test("vercel-blob transfers a blob larger than the memory ceiling in both directions", async (t) => {
  const stub = await vercelStub(t);
  const store = await openBlobStore(uri, { credentialSources: bearer(stub.token) });
  const dir = await tempDir("vercel-memory");
  t.after(() => cleanup(dir));
  const peaks: number[] = [];
  for (const size of SIZES) {
    const { peak } = await measureRoundTrip(store, size, dir);
    peaks.push(peak);
    assert.ok(stub.held().length > 0);
  }
  assertFlatMemory(SIZES, peaks);
  assert.equal(stub.openUploads(), 0);
});

function noSecret(error: unknown, token: string) {
  assert.ok(error instanceof StoreError);
  const secret = token.split("_")[4] as string;
  const all = [
    error.message,
    JSON.stringify(error),
    JSON.stringify(error.details),
    String((error as { cause?: unknown }).cause),
    inspect(error, { depth: 10 }),
  ];
  for (const text of all) {
    assert.ok(!text.includes(token), text);
    assert.ok(!text.includes(secret), text);
  }
}

test("vercel-blob gives each failure its own kind and names the store and operation", async (t) => {
  const stub = await vercelStub(t);
  const hash = sha256Hex(Buffer.from("x"));
  const open = (token: string) => openBlobStore(uri, { credentialSources: bearer(token) });
  const store = await open(stub.token);
  const expect = async (
    run: () => Promise<unknown>,
    kind: string,
    operation: string,
    token = stub.token,
  ) => {
    const error = await run().then(
      () => assert.fail("expected a failure"),
      (e: unknown) => e,
    );
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, kind);
    assert.equal((error.details as { store?: string }).store, uri);
    assert.equal((error.details as { operation?: string }).operation, operation);
    noSecret(error, token);
  };

  await expect(() => store.get(hash), "not_found", "get");

  stub.knobs.refuse.push({ status: 403, code: "store_suspended" });
  await expect(() => store.has(hash), "forbidden", "has");
  stub.knobs.refuse.push({ status: 403, code: "store_suspended" });
  await expect(() => store.put(Buffer.from("x")), "forbidden", "put");

  const real = await store.put(Buffer.from("x"));
  stub.knobs.refuse.push({ status: 403, code: "forbidden", on: "read" });
  await expect(() => store.get(real), "forbidden", "get");

  stub.knobs.unreachable = true;
  await expect(() => store.has(hash), "unavailable", "has");
  await expect(() => store.get(hash), "unavailable", "get");
  stub.knobs.unreachable = false;

  const wrong = `vercel_blob_rw_abc123_wrongwrongwrong`;
  const refused = await open(wrong);
  await expect(() => refused.has(hash), "unauthenticated", "has", wrong);
  await expect(() => refused.get(hash), "unauthenticated", "get", wrong);
});

test("vercel-blob identity never reaches the store of an environment token for another store", async (t) => {
  const stub = await vercelStub(t);
  const saved = process.env.BLOB_READ_WRITE_TOKEN;
  t.after(() => {
    if (saved === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = saved;
  });
  const other = "vercel_blob_rw_zzz999_othersecret";
  const credentialSources = [source({ kind: "identity" })];

  process.env.BLOB_READ_WRITE_TOKEN = other;
  const atOpen = await openBlobStore(uri, { credentialSources }).then(
    () => assert.fail("opened"),
    (e: unknown) => e,
  );
  assert.ok(atOpen instanceof StoreError);
  assert.equal(atOpen.kind, "credential_failed");
  assert.equal((atOpen.details as { store?: string }).store, uri);
  noSecret(atOpen, other);

  delete process.env.BLOB_READ_WRITE_TOKEN;
  const store = await openBlobStore(uri, { credentialSources });
  process.env.BLOB_READ_WRITE_TOKEN = other;
  const hash = sha256Hex(Buffer.from("x"));
  for (const [operation, call] of [
    ["has", () => store.has(hash)],
    ["get", () => store.get(hash)],
    ["put", () => store.put(Buffer.from("x"))],
  ] as const) {
    const error = await call().then(
      () => assert.fail("expected a failure"),
      (e: unknown) => e,
    );
    assert.ok(error instanceof StoreError);
    assert.equal(error.kind, "credential_failed");
    assert.equal((error.details as { operation?: string }).operation, operation);
    noSecret(error, other);
  }
  assert.equal(stub.requests.length, 0);
});

test("vercel-blob rejects a token of another store and a missing credential", async (t) => {
  const stub = await vercelStub(t);
  const other = "vercel_blob_rw_zzz999_othersecret";
  const error = await openBlobStore(uri, { credentialSources: bearer(other) }).then(
    () => assert.fail("opened"),
    (e: unknown) => e,
  );
  assert.ok(error instanceof StoreError);
  assert.equal(error.kind, "credential_failed");
  noSecret(error, other);
  await assert.rejects(openBlobStore(uri, { credentialSources: [source(undefined)] }), {
    kind: "unauthenticated",
  });
  assert.equal(stub.requests.length, 0);
});

test("vercel-blob refuses URIs it does not understand", async (t) => {
  const stub = await vercelStub(t);
  const credentialSources = bearer(stub.token);
  for (const bad of [
    "vercel-blob://abc123/media?access=secret",
    "vercel-blob://abc123/media?region=x",
    "vercel-blob://abc123/a//b",
    "vercel-blob://user:pw@abc123/media",
    "vercel-blob://abc123/media#frag",
    "vercel-blob://bad_id/media",
    "vercel-blob:///media",
  ]) {
    await assert.rejects(openBlobStore(bad, { credentialSources }), { kind: "invalid_input" }, bad);
  }
});

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};
const named = async (t: TestContext, options: Parameters<typeof vercelStub>[1] = {}) => {
  const stub = await vercelStub(t, options);
  const store = await openBlobStore(
    `vercel-blob://abc123/media${options.access === "public" ? "?access=public" : ""}`,
    { credentialSources: bearer(stub.token) },
  );
  return { stub, store, files: openFiles(store) };
};
const isOrder = (error: unknown) =>
  error instanceof StoreError && error.kind === "unavailable" && error.details.reason === "order";

test("a public vercel-blob store keeps no named files and stores nothing when asked to", async (t) => {
  const { stub, files } = await named(t, { access: "public" });
  await assert.rejects(files.put("text", { name: "a.txt" }), {
    kind: "unsupported",
    details: { operation: "files" },
  });
  assert.deepEqual(stub.held(), []);
});

test("vercel-blob finds, removes and sweeps named files across pages, reading past the cache", async (t) => {
  const { stub, store, files } = await named(t);
  stub.knobs.pageSize = 2;
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    ids.unshift((await files.put(`save ${i}`, { name: "notes/Report.md" })).id);
  }
  const other = await files.put("other", { name: "notes/a.txt" });
  const listed = await all(files.byName("notes/Report.md"));
  assert.deepEqual(
    listed.map((entry) => entry.id),
    ids,
  );
  assert.equal((await files.latest("notes/Report.md"))?.id, ids[0]);
  assert.equal((await all(files.find({ prefix: "notes/" }))).length, 6);
  assert.deepEqual(
    (await all(files.find({ pattern: "notes/*.txt" }))).map((entry) => entry.id),
    [other.id],
  );
  const reads = stub.requests.filter(
    ({ url }) => url.includes(".private.blob.") && url.includes("/metadata/"),
  );
  assert.ok(reads.length > 0);
  for (const { url } of reads) assert.equal(new URL(url).searchParams.get("cache"), "0", url);

  const loose = await store.put("held by no entry");
  const sweep = await all(files.sweep({ keepWrittenWithinMs: 0 }));
  assert.deepEqual(
    sweep.map((finding) => [finding.kind, finding.hash]),
    [["unused", loose]],
  );
  assert.equal(await files.removeName("notes/Report.md"), 5);
  assert.equal(await files.latest("notes/Report.md"), undefined);
  assert.equal(
    stub.held().some((name) => name.includes("/metadata/removing/")),
    false,
  );
});

test("vercel-blob records start after a key, page by page, and keep a limit", async (t) => {
  const { stub, store } = await named(t);
  stub.knobs.pageSize = 2;
  const records = recordsOf(store);
  assert.ok(records);
  const keys = Array.from({ length: 7 }, (_, i) => `names/k${i}`);
  for (const key of keys) await records.put(key, new Uint8Array());
  assert.deepEqual(await records.get("names/k0"), new Uint8Array());
  assert.equal(await records.get("names/none"), undefined);
  await records.remove("names/none");

  const found: string[] = [];
  let page = await records.list("names/", { after: "names/k4" });
  found.push(...page.keys);
  while (page.cursor !== undefined) {
    page = await records.list("names/", { cursor: page.cursor });
    found.push(...page.keys);
  }
  assert.deepEqual(found, ["names/k5", "names/k6"]);
  assert.deepEqual(await records.list("names/", { after: "names/k6" }), { keys: [] });
  assert.deepEqual((await records.list("names/", { limit: 1 })).keys, ["names/k0"]);
});

for (const pageSize of [1000, 1]) {
  test(`vercel-blob fails a lookup and a sweep when the service lists out of order, ${pageSize} to a page`, async (t) => {
    const { stub, store, files } = await named(t);
    await files.put("one", { name: "a" });
    await files.put("two", { name: "a" });
    stub.knobs.pageSize = pageSize;
    stub.knobs.reverse = true;
    await assert.rejects(
      files.latest("a").then(() => all(files.byName("a"))),
      isOrder,
    );
    const before = stub.held().sort();
    await assert.rejects(all(files.sweep({ delete: true, keepWrittenWithinMs: 0 })), isOrder);
    assert.deepEqual(stub.held().sort(), before);
    assert.equal((await all(store.list?.() as AsyncIterable<string>)).length, 2);
  });
}

test("the command hides Vercel tokens in its output", (t) => {
  for (const name of ["BLOB_READ_WRITE_TOKEN", "VERCEL_OIDC_TOKEN"]) {
    const saved = process.env[name];
    t.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
    process.env[name] = `secret-of-${name}`;
    assert.equal(redact(`failed with secret-of-${name}`), "failed with [redacted]");
  }
});

test("a token with whitespace around it in the environment is still redacted", (t) => {
  const before = process.env.BLOB_READ_WRITE_TOKEN;
  t.after(() => {
    if (before === undefined) delete process.env.BLOB_READ_WRITE_TOKEN;
    else process.env.BLOB_READ_WRITE_TOKEN = before;
  });
  process.env.BLOB_READ_WRITE_TOKEN = " vercel_blob_rw_abc123_fake\n";
  assert.equal(redact("notes-vercel_blob_rw_abc123_fake.txt"), "notes-[redacted].txt");
});

test("vercel-blob leaves no unhandled rejection when an upload through the real fetch fails or is aborted", {
  timeout: 20_000,
}, async (t) => {
  const server = createServer((request, response) => {
    if (request.method === "PUT") return void request.resume();
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { code: "not_found", message: "stub" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const saved = process.env.VERCEL_BLOB_API_URL;
  process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const unhandled: unknown[] = [];
  const note = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", note);
  t.after(() => {
    process.off("unhandledRejection", note);
    if (saved === undefined) delete process.env.VERCEL_BLOB_API_URL;
    else process.env.VERCEL_BLOB_API_URL = saved;
    server.closeAllConnections();
    server.close();
  });
  const store = await openBlobStore(uri, {
    credentialSources: bearer("vercel_blob_rw_abc123_secret"),
  });

  const wrong = store.putStream("a".repeat(64), new Blob(["other bytes"]).stream(), { size: 11 });
  await assert.rejects(wrong, { kind: "hash_mismatch" });
  const broken = store.putStream("b".repeat(64), chunked(2, "error"), { size: 8 * MiB });
  await assert.rejects(broken, /source failed/);
  const stop = new AbortController();
  const aborted = store.putStream(
    "c".repeat(64),
    chunked(2, "hang", (n) => n === 2 && setTimeout(() => stop.abort(new Error("stop")), 20)),
    { size: 8 * MiB, signal: stop.signal },
  );
  await assert.rejects(aborted, /stop/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(unhandled, []);
});
