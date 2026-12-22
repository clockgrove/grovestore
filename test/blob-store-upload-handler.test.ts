import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { type BlobStore, StoreRegistry } from "../src/blob-store.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import {
  type RulesStore,
  type StoreRules,
  openBlobStore,
  StoreError,
  uploadHandler,
  withRules,
} from "../src/index.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

const KEY_ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/0123456789";

const png = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4,
]);
const text = new TextEncoder().encode("just some plain words, not an image at all");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function open() {
  const stub = createS3Stub("aws", { keys: { [KEY_ID]: SECRET } });
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(createS3Adapter({ requestHandler: stub }))
    .registerCredentialSource({
      name: "keys",
      resolve: async () => ({ kind: "key", id: KEY_ID, secret: SECRET }),
    })
    .open("s3://bucket/pre/fix");
  return { stub, store };
}

const post = (handler: (r: Request) => Promise<Response>, body: unknown) =>
  handler(
    new Request("https://app.example/uploads", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

async function expectError(res: Response, status: number, kind: string, rule?: string) {
  assert.equal(res.status, status);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const { error } = (await res.json()) as {
    error: { kind: string; rule?: string; message: string };
  };
  assert.equal(error.kind, kind);
  assert.equal(error.rule, rule);
  assert.equal(typeof error.message, "string");
}

async function setup(rules?: StoreRules, expiresInS?: number) {
  const { stub, store } = await open();
  const target: BlobStore = rules ? withRules(store, rules) : store;
  const handler = uploadHandler(target, expiresInS ? { expiresInS } : {});
  return { stub, store: target, handler };
}

async function upload(
  handler: (r: Request) => Promise<Response>,
  stub: { fetch: typeof fetch },
  bytes: Uint8Array,
  claim: { type?: string; name?: string } = {},
) {
  const hash = sha(bytes);
  const res = await post(handler, { hash, size: bytes.length, ...claim });
  assert.equal(res.status, 200);
  const link = (await res.json()) as {
    url: string;
    method: string;
    headers: Record<string, string>;
    expiresAt: string;
    expiresInS: number;
  };
  assert.equal(link.expiresInS, 900);
  assert.ok(!Number.isNaN(Date.parse(link.expiresAt)));
  const put = await stub.fetch(link.url, {
    method: link.method,
    headers: link.headers,
    body: bytes,
  });
  assert.equal(put.ok, true);
  return { hash, done: await post(handler, { hash, uploaded: true, ...claim }) };
}

describe("uploadHandler", () => {
  it("rejects a bad link life at creation", async () => {
    const { store } = await open();
    for (const expiresInS of [0, -1, 1.5, Number.NaN])
      assert.throws(
        () => uploadHandler(store, { expiresInS }),
        (e) => e instanceof StoreError && e.kind === "invalid_input",
      );
  });

  it("works without rules", async () => {
    const { stub, handler, store } = await setup();
    const { hash, done } = await upload(handler, stub, png);
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { hash, size: png.length, type: "image/png" });
    assert.equal(await store.has(hash), true);
  });

  it("answers 400, 405 and 501 for bad requests", async () => {
    const { handler } = await setup();
    const get = await handler(new Request("https://app.example/uploads"));
    await expectError(get, 405, "invalid_input");
    assert.equal(get.headers.get("allow"), "POST");
    await expectError(await post(handler, "{nope"), 400, "invalid_input");
    await expectError(await post(handler, "[1]"), 400, "invalid_input");
    await expectError(await post(handler, { hash: "xyz", size: 1 }), 400, "invalid_input");
    await expectError(await post(handler, { hash: sha(png), size: -1 }), 400, "invalid_input");
    await expectError(
      await post(handler, { hash: sha(png), size: 1, type: "" }),
      400,
      "invalid_input",
    );
    const memory = uploadHandler(await openBlobStore("memory:"));
    await expectError(await post(memory, { hash: sha(png), size: 1 }), 501, "unsupported");
  });

  it("refuses a claim before signing a link", async () => {
    const { stub, handler } = await setup({
      maxSize: 10,
      types: ["image/png"],
      names: /\.png$/,
    });
    const before = stub.requests.length;
    const hash = sha(png);
    await expectError(await post(handler, { hash, size: 11 }), 422, "invalid_input", "size");
    await expectError(
      await post(handler, { hash, size: 5, type: "text/plain" }),
      422,
      "invalid_input",
      "type",
    );
    await expectError(
      await post(handler, { hash, size: 5, name: "a.exe" }),
      422,
      "invalid_input",
      "name",
    );
    assert.equal(stub.requests.length, before);
  });

  it("refuses a link life above the rules", async () => {
    const { handler } = await setup({ maxLinkLifeS: 60 }, 120);
    await expectError(
      await post(handler, { hash: sha(png), size: 5 }),
      422,
      "invalid_input",
      "link",
    );
  });

  it("accepts an allowed upload and reports the detected type", async () => {
    const { stub, handler, store } = await setup({ types: ["image/*"], matchType: true });
    const { hash, done } = await upload(handler, stub, png, { type: "image/png", name: "a.png" });
    assert.equal(done.status, 200);
    assert.deepEqual(await done.json(), { hash, size: png.length, type: "image/png" });
    assert.equal(await store.has(hash), true);
  });

  it("removes content whose bytes are not an allowed type", async () => {
    const { stub, handler, store } = await setup({ types: ["image/png"], matchType: true });
    const { hash, done } = await upload(handler, stub, text, { type: "image/png" });
    assert.equal(((await done.clone().json()) as { blob: string }).blob, "removed");
    await expectError(done, 422, "invalid_input", "type");
    assert.equal(await store.has(hash), false);
  });

  it("refuses a claim before reading and keeps a blob another caller stored", async () => {
    const { handler, store } = await setup({
      names: /\.png$/,
      types: ["image/*"],
      matchType: true,
    });
    const hash = await (store as RulesStore).put(png, { name: "a.png", contentType: "image/png" });
    const byName = await post(handler, { hash, uploaded: true, name: "x.exe" });
    assert.equal(((await byName.clone().json()) as { blob?: string }).blob, undefined);
    await expectError(byName, 422, "invalid_input", "name");
    assert.equal(await store.has(hash), true);

    const byType = await post(handler, { hash, uploaded: true, type: "image/gif" });
    assert.equal(((await byType.clone().json()) as { blob: string }).blob, "kept");
    await expectError(byType, 422, "invalid_input", "type");
    assert.equal(await store.has(hash), true);
  });

  it("keeps undetectable bytes a claim could store", async () => {
    const { handler, store } = await setup({ types: ["text/plain", "image/png"], matchType: true });
    const hash = await (store as RulesStore).put(text, { contentType: "text/plain" });
    const done = await post(handler, { hash, uploaded: true, type: "image/png" });
    assert.equal(((await done.clone().json()) as { blob: string }).blob, "kept");
    await expectError(done, 422, "invalid_input", "type");
    assert.equal(await store.has(hash), true);
  });

  it("reports a refused blob it could not remove", async () => {
    const { stub, store } = await open();
    const failing: BlobStore = Object.create(store, {
      remove: {
        value: async () => {
          throw new StoreError("forbidden", "no delete");
        },
      },
    });
    const handler = uploadHandler(withRules(failing, { checks: [() => false] }));
    const { hash, done } = await upload(handler, stub, png);
    const body = (await done.clone().json()) as {
      blob: string;
      removeError: { kind: string };
    };
    assert.equal(body.blob, "remove_failed");
    assert.equal(body.removeError.kind, "forbidden");
    await expectError(done, 422, "invalid_input", "check");
    assert.equal(await store.has(hash), true);
  });

  it("gives every check the whole content", async () => {
    const seen: number[] = [];
    const read = async (file: { stream(): ReadableStream<Uint8Array> }) => {
      let length = 0;
      for await (const chunk of file.stream()) length += chunk.length;
      seen.push(length);
      return true;
    };
    const { stub, handler } = await setup({ checks: [read, read] });
    const { done } = await upload(handler, stub, png);
    assert.equal(done.status, 200);
    assert.deepEqual(seen, [png.length, png.length]);
  });

  it("removes content a check refuses, and keeps but hides what a check throws", async () => {
    const refuse = await setup({ checks: [() => false] });
    const refused = await upload(refuse.handler, refuse.stub, png);
    await expectError(refused.done, 422, "invalid_input", "check");
    assert.equal(await refuse.store.has(refused.hash), false);

    const boom = await setup({
      checks: [
        () => {
          throw new Error("secret detail");
        },
      ],
    });
    const broke = await upload(boom.handler, boom.stub, png);
    assert.equal(broke.done.status, 500);
    assert.doesNotMatch(await broke.done.text(), /secret/);
    assert.equal(await boom.store.has(broke.hash), true);
  });

  it("lets a check read the content through open", async () => {
    let seen = 0;
    const { stub, handler } = await setup({
      checks: [
        async (file) => {
          for await (const chunk of file.stream()) seen += chunk.length;
        },
      ],
    });
    const { done } = await upload(handler, stub, png);
    assert.equal(done.status, 200);
    assert.equal(seen, png.length);
  });

  it("removes a blob whose bytes do not match the hash", async () => {
    const { stub, handler, store } = await setup();
    const hash = sha(png);
    const res = await post(handler, { hash, size: text.length });
    const link = (await res.json()) as {
      url: string;
      method: string;
      headers: Record<string, string>;
    };
    await stub.fetch(link.url, { method: link.method, headers: link.headers, body: text });
    const done = await post(handler, { hash, uploaded: true });
    assert.notEqual(done.status, 200);
    assert.equal(await store.has(hash), false);
  });
});
