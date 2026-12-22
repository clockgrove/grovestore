import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { CredentialAnswer } from "../src/blob-store.ts";
import { openBlobStore } from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { contentDispositionFor } from "../src/blob-store-core.ts";
import { azStub } from "./helpers/az-stub.ts";

const key: CredentialAnswer = {
  kind: "accountKey",
  accountKey: Buffer.alloc(32, 42).toString("base64"),
  identity: "alice",
};
const open = (stub: Awaited<ReturnType<typeof azStub>>) =>
  openBlobStore("az://account/container/pre", {
    adapters: [createAzAdapter(stub.transport)],
    credentialSources: [
      {
        name: "test",
        async resolve() {
          return key;
        },
      },
    ],
  });

const name = 'résumé "final"\r\n.pdf';
const bytes = Buffer.from("share me");
const hash = createHash("sha256").update(bytes).digest("hex");

test("az share signs the content type and disposition into the link and the link answers with them", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  await stub.place(hash, bytes);
  const { url } = await store.share!(hash, {
    expiresInS: 60,
    contentType: "image/png",
    fileName: name,
    disposition: "attachment",
  });
  const query = new URL(url).searchParams;
  assert.equal(query.get("rsct"), "image/png");
  const expected = contentDispositionFor("attachment", name);
  assert.equal(query.get("rscd"), expected);
  const res = await stub.fetch(url);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
  assert.equal(res.headers.get("content-type"), "image/png");
  const disposition = res.headers.get("content-disposition") ?? "";
  assert.equal(disposition, expected);
  assert.match(disposition, /^attachment/);
  assert.doesNotMatch(disposition, /[^\x20-\x7e]/);

  const tampered = new URL(url);
  tampered.searchParams.set("rscd", "inline");
  assert.equal((await stub.fetch(tampered.toString())).status, 403);
});

test("az share with only a disposition answers inline, and a plain share signs no response headers", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  await stub.place(hash, bytes);
  const inline = await store.share!(hash, { expiresInS: 60, disposition: "inline" });
  const res = await stub.fetch(inline.url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-disposition"), "inline");
  const plain = new URL((await store.share!(hash, { expiresInS: 60 })).url).searchParams;
  assert.equal(plain.has("rsct"), false);
  assert.equal(plain.has("rscd"), false);
});

test("az share refuses an unknown option", async (t) => {
  const stub = await azStub(t);
  const store = await open(stub);
  await stub.place(hash, bytes);
  await assert.rejects(
    store.share!(hash, { expiresInS: 60, download: true } as never),
    (error: unknown) => (error as { kind?: string }).kind === "invalid_input",
  );
});
