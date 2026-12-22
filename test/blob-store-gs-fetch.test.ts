import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { openBlobStore } from "../src/blob-store.ts";
import { sha256Hex } from "../src/sha256.ts";
import { gsStub } from "./helpers/gs-stub.ts";

const serviceAccount = {
  kind: "serviceAccount" as const,
  projectId: "gs-tests",
  clientEmail: "test@example.invalid",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const credentialSources = [
  {
    name: "gs",
    async resolve() {
      return serviceAccount;
    },
  },
];

test("gs sends every upload request and the read through the caller's fetch", async (t) => {
  const { adapter, stats, endpoint } = await gsStub(t);
  const calls: { method: string; url: string; range: string | null }[] = [];
  let streamed = 0;
  const store = await openBlobStore("gs://my-bucket/pre", {
    adapters: [adapter],
    credentialSources,
    fetch: (input, init = {}) => {
      calls.push({
        method: init.method ?? "GET",
        url: String(input),
        range: new Headers(init.headers).get("content-range"),
      });
      // Count every body byte that goes through this fetch.
      const body =
        init.body instanceof ReadableStream
          ? init.body.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                  streamed += chunk.byteLength;
                  controller.enqueue(chunk);
                },
              }),
            )
          : init.body;
      return fetch(input, { ...init, body } as RequestInit);
    },
  });
  const bytes = Buffer.alloc(12 * 1024 * 1024 + 12345);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
  const hash = await store.put(bytes);
  assert.equal(hash, sha256Hex(bytes));

  const posts = calls.filter((c) => c.method === "POST" && c.url.includes("/upload/"));
  const puts = calls.filter((c) => c.method === "PUT" && c.url.startsWith(`${endpoint}/session-`));
  assert.equal(posts.length, stats.created);
  assert.equal(stats.created, 1);
  assert.equal(stats.writes, 1);
  assert.equal(stats.received, bytes.length);
  assert.ok(puts.length >= 1);
  assert.ok(puts.every((c) => c.range !== null));
  // Every byte the stub received for the upload went through the caller's fetch.
  assert.equal(streamed, bytes.length);

  const before = calls.length;
  assert.deepEqual(Buffer.from(await store.get(hash)), bytes);
  assert.ok(calls.length > before);
  assert.ok(calls.slice(before).some((c) => c.method === "GET" && c.url.includes(hash)));
});
