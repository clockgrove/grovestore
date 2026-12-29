import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, describe, it } from "node:test";
import {
  memoryAdapter,
  openFiles,
  type StoreBackend,
  StoreRegistry,
  type StoreRules,
  serveStore,
  withRules,
} from "../src/core.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ORIGIN = "https://app.test";
const png = Uint8Array.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...new Array(24).fill(1),
]);
const html = new TextEncoder().encode("<html><script>alert(1)</script></html>");

type Handler = (request: Request) => Promise<Response>;

const post = (handler: Handler, path: string, body: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return handler(
    new Request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "content-length": String(bytes.length) },
      body: bytes,
    }),
  );
};

/** A memory store with upload links whose browser writes straight to the backend, wrapped in rules. */
async function direct(rules: StoreRules, files = true, outer?: StoreRules) {
  const backends: StoreBackend[] = [];
  const registry = new StoreRegistry({ builtIns: false }).registerAdapter({
    scheme: "memory",
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      backends.push(backend);
      return {
        ...backend,
        async uploadLink(hash, { size, expiresInS }) {
          return {
            url: `https://bucket.test/${hash}`,
            method: "PUT" as const,
            headers: { "content-length": String(size) },
            expiresAt: new Date(Date.now() + expiresInS * 1000),
            expiresInS,
          };
        },
      };
    },
  });
  const inner = await registry.open("memory:");
  const ruled = withRules(inner, rules);
  const store = outer ? withRules(ruled, outer) : ruled;
  const fileStore = openFiles(store);
  const handler = serveStore(files ? fileStore : store, {
    authorize: () => true,
    reuseStored: true,
    uploadSecret: "s".repeat(40),
  });
  const browser = (bytes: Uint8Array) => backends[0]?.put?.(sha(bytes), bytes);
  return { inner, store, files: fileStore, handler, browser };
}

type Up = Awaited<ReturnType<typeof direct>>;
const start = (up: Up, name: string, bytes: Uint8Array, contentType?: string) =>
  post(up.handler, `/${name}?upload`, {
    hash: sha(bytes),
    size: bytes.length,
    ...(contentType === undefined ? {} : { contentType }),
  });
const complete = (up: Up, name: string, token: string) =>
  post(up.handler, `/${name}?complete`, { token });

async function upload(up: Up, name: string, bytes: Uint8Array, contentType?: string) {
  const started = await start(up, name, bytes, contentType);
  assert.equal(started.status, 200, await started.clone().text());
  const { token } = (await started.json()) as { token: string };
  await up.browser(bytes);
  return complete(up, name, token);
}

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { kind: string; rule?: string } }).error;

async function names(files: Up["files"]) {
  const out: string[] = [];
  for await (const entry of files.find({ prefix: "" })) out.push(entry.name ?? "");
  return out;
}

describe("serveStore direct uploads under rules", () => {
  it("refuses a claim the rules refuse before signing a link", async () => {
    const up = await direct({ types: ["image/*"], names: /^[a-z]+\.png$/, maxSize: 100 });
    const cases: Array<[string, Uint8Array, string | undefined, string]> = [
      ["Evil.HTML", png, "image/png", "name"],
      ["a.png", png, "text/html", "type"],
      ["a.png", new Uint8Array(101), "image/png", "size"],
    ];
    for (const [name, bytes, type, rule] of cases) {
      const response = await start(up, name, bytes, type);
      assert.equal(response.status, 422, rule);
      assert.deepEqual(await errorOf(response), { kind: "invalid_input", rule });
    }
  });

  it("checks the bytes and runs the checks before the entry is written", async () => {
    const ran: string[] = [];
    const up = await direct({
      types: ["image/*"],
      names: /^[a-z]+\.png$/,
      matchType: true,
      checks: [
        (file) => {
          if (file.name !== undefined) ran.push(file.name);
          return file.name !== "virus.png";
        },
      ],
    });
    const mismatch = await upload(up, "a.png", html, "image/png");
    assert.equal(mismatch.status, 422);
    assert.deepEqual(await errorOf(mismatch), {
      kind: "invalid_input",
      rule: "type",
      reason: "mismatch",
    });
    assert.deepEqual(ran, []);

    const virus = await upload(up, "virus.png", png, "image/png");
    assert.equal(virus.status, 422);
    assert.deepEqual(await errorOf(virus), { kind: "invalid_input", rule: "check" });
    assert.deepEqual(ran, ["virus.png"]);
    assert.deepEqual(await names(up.files), []);

    // The refused bytes are kept, since a caller with another name could store them.
    assert.equal(await up.inner.has(sha(png)), true);
    const other = png.slice();
    other[20] = 7;
    const good = await upload(up, "good.png", other);
    assert.equal(good.status, 201);
    const entry = (await good.json()) as { name: string; contentType: string };
    assert.deepEqual([entry.name, entry.contentType], ["good.png", "image/png"]);
    assert.deepEqual(ran, ["virus.png", "good.png"]);
    assert.deepEqual(await names(up.files), ["good.png"]);
  });

  it("never removes refused bytes a file entry points at", async () => {
    const up = await direct({ checks: [(file) => file.name !== "bad.png"] });
    const started = await start(up, "bad.png", png);
    const { token } = (await started.json()) as { token: string };
    await up.browser(png);
    // Another caller files the same bytes before the upload completes.
    const kept = await up.files.put(png, { name: "ok.png" });
    const refused = await complete(up, "bad.png", token);
    assert.equal(refused.status, 422);
    assert.deepEqual(await errorOf(refused), { kind: "invalid_input", rule: "check" });
    assert.equal(await up.inner.has(sha(png)), true);
    assert.deepEqual(await names(up.files), ["ok.png"]);
    assert.equal((await up.files.latest("ok.png"))?.id, kept.id);
  });

  it("applies the rules to a plain store's direct uploads", async () => {
    const up = await direct({ types: ["image/png"], checks: [() => false] }, false);
    const refusedClaim = await post(up.handler, `/${sha(html)}?upload`, {
      size: html.length,
      contentType: "text/html",
    });
    assert.equal(refusedClaim.status, 422);
    assert.deepEqual(await errorOf(refusedClaim), { kind: "invalid_input", rule: "type" });

    const started = await post(up.handler, `/${sha(png)}?upload`, { size: png.length });
    const { token } = (await started.json()) as { token: string };
    await up.browser(png);
    const done = await post(up.handler, `/${sha(png)}?complete`, { token });
    assert.equal(done.status, 422);
    assert.deepEqual(await errorOf(done), { kind: "invalid_input", rule: "check" });
    assert.equal(await up.inner.has(sha(png)), false);
  });

  it("keeps refused bytes when a check looked at the claim, and removes them when it did not", async () => {
    const text = new TextEncoder().encode("a,b\n1,2\n");
    const cases: Array<[string, StoreRules["checks"], boolean]> = [
      ["claimed type", [(file) => file.claimedType === "text/csv"], true],
      ["name", [(file) => file.name?.endsWith(".csv") === true], true],
      ["spread", [(file) => ({ ...file }).claimedType === "text/csv"], true],
      ["in", [(file) => "name" in file && file.name === "a.csv"], true],
      ["bytes", [(file) => file.size > 100], false],
      ["both", [(file) => file.claimedType === "text/csv", () => false], false],
    ];
    for (const [label, checks, kept] of cases)
      for (const files of [true, false]) {
        const up = await direct({ types: ["text/*"], checks }, files);
        const done = await upload(up, files ? "x.txt" : sha(text), text, "text/plain");
        assert.equal(done.status, 422, label);
        assert.deepEqual(await errorOf(done), { kind: "invalid_input", rule: "check" });
        assert.equal(await up.inner.has(sha(text)), kept, `${label}, files: ${files}`);
      }
  });

  it("never removes stored bytes it refuses to reuse", async () => {
    const cases: StoreRules[] = [
      { types: ["text/*"], checks: [(file) => file.claimedType === "text/csv"] },
      { checks: [(file) => file.name?.endsWith(".csv") === true] },
      { checks: [() => false] },
      { types: ["image/*"] },
      { maxSize: 5 },
    ];
    for (const rules of cases)
      for (const files of [true, false]) {
        const up = await direct(rules, files);
        const hash = await up.inner.put(html);
        const refused = await post(up.handler, `/${files ? "x.txt" : hash}?stored`, {
          hash,
          size: html.length,
          contentType: "text/plain",
        });
        assert.equal(refused.status, 422);
        assert.equal(await up.inner.has(hash), true);
      }
  });
});

describe("served upload claims", () => {
  // Inspecting a PUT stream needs the Node entry point to register temporary file support.
  before(async () => {
    await import("../src/index.ts");
  });
  const csv = new TextEncoder().encode("a,b\n1,2\n");
  const hash = sha(csv);
  const type = "text/csv";

  function put(
    up: Up,
    bytes: Uint8Array,
    contentType?: string,
    name = sha(bytes),
    size: number | null = bytes.length,
  ) {
    const headers = new Headers();
    if (size !== null) headers.set("content-length", String(size));
    if (contentType) headers.set("content-type", contentType);
    return up.handler(new Request(`${ORIGIN}/${name}`, { method: "PUT", headers, body: bytes }));
  }

  function reuse(up: Up, bytes: Uint8Array, contentType: string) {
    return post(up.handler, `/${sha(bytes)}?stored`, { size: bytes.length, contentType });
  }

  it("accepts declared CSV and reuses the stored bytes", async () => {
    const up = await direct({ types: [type] }, false);
    assert.equal((await put(up, csv, type)).status, 201);
    assert.deepEqual(await up.inner.get(hash), csv);
    assert.equal((await reuse(up, csv, type)).status, 200);
  });

  it("rejects missing or disallowed CSV types before storing", async () => {
    const up = await direct({ types: [type] }, false);
    for (const contentType of [undefined, "text/plain"]) {
      const response = await put(up, csv, contentType);
      assert.equal(response.status, 422);
      assert.equal((await errorOf(response)).rule, "type");
      assert.equal(await up.inner.has(hash), false);
    }
  });

  it("rejects mislabeled PNG on PUT and reuse", async () => {
    const up = await direct({ matchType: true }, false);
    const mismatch = async (response: Response) => {
      assert.equal(response.status, 422);
      assert.deepEqual(await errorOf(response), {
        kind: "invalid_input",
        rule: "type",
        reason: "mismatch",
      });
    };
    await mismatch(await put(up, png, "text/plain"));
    assert.equal(await up.inner.has(sha(png)), false);
    await up.inner.put(png);
    await mismatch(await reuse(up, png, "text/plain"));
  });

  it("reports the same claim for completion, reuse and PUT", async () => {
    const seen: (string | undefined)[] = [];
    const up = await direct(
      {
        checks: [
          (file) => {
            seen.push(file.claimedType);
            return true;
          },
        ],
      },
      false,
    );
    assert.equal((await upload(up, hash, csv, type)).status, 200);
    assert.equal((await reuse(up, csv, type)).status, 200);
    assert.equal((await put(up, csv, type)).status, 201);
    assert.deepEqual(seen, [type, type, type]);
  });

  it("passes the claim to both rules stores", async () => {
    const seen: Record<string, string | undefined> = {};
    const rules = (layer: string): StoreRules => ({
      checks: [
        (file) => {
          seen[layer] = file.claimedType;
          return true;
        },
      ],
    });
    const up = await direct(rules("inner"), false, rules("outer"));
    assert.equal((await put(up, csv, type)).status, 201);
    assert.deepEqual(seen, { inner: type, outer: type });
  });

  it("preserves named file acceptance and refusal", async () => {
    const up = await direct({ types: [type] });
    assert.equal((await put(up, csv, type, "ok.csv")).status, 201);
    assert.equal((await up.files.latest("ok.csv"))?.contentType, type);
    const refused = await put(up, csv, "text/plain", "bad.csv");
    assert.equal(refused.status, 422);
    assert.equal((await errorOf(refused)).rule, "type");
    assert.deepEqual(await names(up.files), ["ok.csv"]);
  });

  it("requires a length and verifies the hash and size before type checks", async () => {
    const up = await direct({ types: [type] }, false);
    assert.equal((await put(up, csv, type, hash, null)).status, 411);
    for (const response of [
      await put(up, csv, type, sha(png)),
      await put(up, csv, type, hash, csv.length + 1),
      await put(up, csv, type, hash, csv.length - 1),
    ]) {
      assert.equal(response.status, 422);
      assert.deepEqual(await errorOf(response), { kind: "hash_mismatch" });
    }
    assert.equal(await up.inner.has(hash), false);
  });
});
