import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { IHttpClient } from "@azure/storage-blob";
import { type BlobStore, openBlobStore, StoreError } from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const uri = "az://account/container/pre";
const accountKey = Buffer.alloc(32, 42).toString("base64");
const PART = 64 * 1024;

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function data(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

async function setup(t: Parameters<typeof azStub>[0]) {
  const stub = await azStub(t);
  const staged: string[] = [];
  const hooks: { afterStage?: () => void } = {};
  const transport: IHttpClient = {
    async sendRequest(request) {
      const response = await stub.transport.sendRequest(request);
      if (request.method === "PUT" && new URL(request.url).searchParams.get("comp") === "block") {
        staged.push(new URL(request.url).searchParams.get("blockid") ?? "");
        hooks.afterStage?.();
      }
      return response;
    },
  };
  // Each call opens a store of its own from a fresh registry, as a later process would.
  const open = (): Promise<BlobStore> =>
    openBlobStore(uri, {
      adapters: [createAzAdapter(transport)],
      credentialSources: [
        {
          name: "test",
          resolve: async () => ({ kind: "accountKey", accountKey, identity: "alice" }),
        },
      ],
    });
  return { stub, staged, hooks, open };
}

async function withFile<T>(bytes: Uint8Array, run: (path: string) => Promise<T>) {
  const dir = await tempDir("resume-az");
  try {
    const path = join(dir, "file.bin");
    await writeFile(path, bytes);
    return await run(path);
  } finally {
    await cleanup(dir);
  }
}

test("az describes resumable uploads whose parts it cannot remove", async (t) => {
  const { open } = await setup(t);
  const store = await open();
  const { operations } = await store.describe();
  assert.equal(operations.put.resumes, true);
  assert.equal(operations.put.removesParts, false);
});

test("az pauses after a stored part and continues in a new store", async (t) => {
  const { stub, staged, hooks, open } = await setup(t);
  const bytes = data(PART * 2 + 1000, 3);
  const hash = sha(bytes);
  await withFile(bytes, async (path) => {
    const first = await open();
    const controller = new AbortController();
    hooks.afterStage = () => controller.abort(new Error("paused"));
    let token = "";
    await assert.rejects(
      first.putFile(path, {
        partSize: PART,
        signal: controller.signal,
        onResumeToken: (value) => {
          token = value;
        },
      }),
      /paused/,
    );
    hooks.afterStage = undefined;
    assert.equal(staged.length, 1);
    assert.equal(stub.inspect(hash).exists, false);
    const parsed = JSON.parse(token);
    assert.ok(token.length < 400);
    assert.ok(!token.includes(accountKey));
    assert.doesNotMatch(token, /sig=|SharedKey|Bearer/i);
    assert.equal(parsed.hash, hash);

    const second = await open();
    assert.equal(await second.putFile(path, { resume: token }), hash);
    assert.equal(staged.length, 3);
    assert.equal(new Set(staged).size, 3);
    assert.deepEqual(await (await open()).get(hash), bytes);
  });
});

test("az refuses to continue with a changed file and stores nothing", async (t) => {
  const { stub, hooks, open } = await setup(t);
  const bytes = data(PART * 3, 4);
  await withFile(bytes, async (path) => {
    const store = await open();
    const controller = new AbortController();
    hooks.afterStage = () => controller.abort(new Error("paused"));
    let token = "";
    await assert.rejects(
      store.putFile(path, {
        partSize: PART,
        signal: controller.signal,
        onResumeToken: (value) => {
          token = value;
        },
      }),
      /paused/,
    );
    hooks.afterStage = undefined;
    const changed = Uint8Array.from(bytes);
    changed[PART + 5] = (changed[PART + 5] ?? 0) ^ 0xff;
    await writeFile(path, changed);
    await assert.rejects(
      (await open()).putFile(path, { resume: token }),
      (error) =>
        error instanceof StoreError &&
        error.kind === "hash_mismatch" &&
        (error.details as { reason?: string }).reason === "changed",
    );
    assert.equal(stub.inspect(sha(bytes)).exists, false);
    assert.equal(stub.inspect(sha(changed)).exists, false);
    assert.equal(stub.state.commits, 0);
  });
});

test("az abandons an upload by leaving its blocks to expire", async (t) => {
  const { stub, hooks, open } = await setup(t);
  const bytes = data(PART * 2, 5);
  await withFile(bytes, async (path) => {
    const store = await open();
    const controller = new AbortController();
    hooks.afterStage = () => controller.abort(new Error("paused"));
    let token = "";
    await assert.rejects(
      store.putFile(path, {
        partSize: PART,
        signal: controller.signal,
        onResumeToken: (value) => {
          token = value;
        },
      }),
      /paused/,
    );
    hooks.afterStage = undefined;
    assert.equal(await (await open()).abandonUpload?.(token), false);
    assert.equal(stub.inspect(sha(bytes)).exists, false);
    // The abandoned blocks stay staged; a plain upload of the same blob beside them still lands.
    assert.equal(await (await open()).putFile(path), sha(bytes));
    assert.equal(stub.inspect(sha(bytes)).exists, true);
  });
});
