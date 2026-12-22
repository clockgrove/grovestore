import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { IHttpClient } from "@azure/storage-blob";
import { type CredentialSource, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { azAdapter, createAzAdapter } from "../src/blob-store-az.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { type Azurite, startAzurite } from "./helpers/azurite.ts";

let azurite: Azurite;
before(
  async () => {
    azurite = await startAzurite();
  },
  { timeout: 90_000 },
);
after(() => azurite?.stop());

test("the store suite passes the az adapter over the wire against Azurite", async () => {
  const { account, accountKey, endpoint, service } = azurite;
  const container = service.getContainerClient("suite");
  await container.create();
  const key: CredentialSource = {
    name: "azurite-key",
    resolve: async () => ({ kind: "accountKey", accountKey }),
  };
  const report = await runStoreSuite({
    adapter: azAdapter,
    uri: `az://${account}/suite/media?endpoint=${encodeURIComponent(endpoint)}`,
    credentialSources: [key],
    place: async (hash, bytes) => {
      await container.getBlockBlobClient(`media/sha256/${hash}`).uploadData(bytes);
    },
  });
  assert.equal(report.passed, true, JSON.stringify(report.checks, null, 2));
  assert.deepEqual(report.skipped, ["put unsupported", "upload link"]);
});

function resumeData(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("a paused resumable upload continues in a new store with only the missing blocks, over the wire", async () => {
  const PART = 256 * 1024;
  const { account, accountKey, endpoint, service } = azurite;
  await service.getContainerClient("resume").create();
  const staged: string[] = [];
  let pauseAfter = 0;
  let controller = new AbortController();
  const httpClient: IHttpClient = {
    async sendRequest(request) {
      const body = request.body;
      if (
        body !== undefined &&
        body !== null &&
        typeof body !== "string" &&
        !(body instanceof Uint8Array)
      )
        throw new Error("the counting client sends only buffered bodies");
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers.rawHeaders(),
        ...(body === undefined || body === null ? {} : { body: body as string | Uint8Array }),
        signal: (request.abortSignal as AbortSignal | undefined) ?? null,
      });
      const headers = request.headers.clone();
      for (const name of Object.keys(request.headers.rawHeaders())) headers.remove(name);
      for (const [name, value] of response.headers) headers.set(name, value);
      const bodyAsText = await response.text();
      const url = new URL(request.url);
      if (request.method === "PUT" && url.searchParams.get("comp") === "block") {
        staged.push(url.searchParams.get("blockid") ?? "");
        if (staged.length === pauseAfter) controller.abort(new Error("paused"));
      }
      return { request, headers, status: response.status, bodyAsText };
    },
  };
  const key: CredentialSource = {
    name: "azurite-key",
    resolve: async () => ({ kind: "accountKey", accountKey }),
  };
  const open = () =>
    new StoreRegistry({ builtIns: false })
      .registerAdapter(createAzAdapter(httpClient))
      .registerCredentialSource(key)
      .open(`az://${account}/resume/media?endpoint=${encodeURIComponent(endpoint)}`);
  const dir = await tempDir("azurite-resume");
  try {
    const pause = async (path: string) => {
      staged.length = 0;
      pauseAfter = 1;
      controller = new AbortController();
      let token = "";
      await assert.rejects(
        (await open()).putFile(path, {
          partSize: PART,
          signal: controller.signal,
          onResumeToken: (value) => {
            token = value;
          },
        }),
        /paused/,
      );
      pauseAfter = 0;
      assert.equal(staged.length, 1);
      JSON.parse(token);
      assert.ok(!token.includes(accountKey));
      return token;
    };

    const path = join(dir, "file.bin");
    const bytes = resumeData(600 * 1024, 1);
    await writeFile(path, bytes);
    const hash = sha256Of(bytes);
    const operations = (await (await open()).describe()).operations.put;
    assert.equal(operations.resumes, true);
    assert.equal(operations.removesParts, false);
    const token = await pause(path);
    const firstBlock = staged[0];
    assert.equal(await (await open()).has(hash), false);

    staged.length = 0;
    const store = await open();
    assert.equal(await store.putFile(path, { resume: token }), hash);
    assert.equal(staged.length, 2);
    assert.ok(firstBlock && !staged.includes(firstBlock));
    const reader = await new StoreRegistry({ builtIns: false })
      .registerAdapter(azAdapter)
      .registerCredentialSource(key)
      .open(`az://${account}/resume/media?endpoint=${encodeURIComponent(endpoint)}`);
    assert.deepEqual(await reader.get(hash), bytes);

    const second = resumeData(600 * 1024, 2);
    await writeFile(path, second);
    const secondToken = await pause(path);
    const changed = Uint8Array.from(second);
    changed[7] = (changed[7] ?? 0) ^ 0xff;
    await writeFile(path, changed);
    await assert.rejects(
      (await open()).putFile(path, { resume: secondToken }),
      (error) =>
        error instanceof StoreError &&
        error.kind === "hash_mismatch" &&
        error.details.reason === "changed",
    );
    assert.equal(await store.has(sha256Of(second)), false);
    assert.equal(await store.has(sha256Of(changed)), false);
    assert.equal(await (await open()).abandonUpload?.(secondToken), false);

    const emptyPath = join(dir, "empty.bin");
    await writeFile(emptyPath, new Uint8Array(0));
    const emptyHash = sha256Of(new Uint8Array(0));
    staged.length = 0;
    assert.equal(await (await open()).putFile(emptyPath, { onResumeToken: () => {} }), emptyHash);
    assert.equal(staged.length, 0);
    assert.deepEqual(await reader.get(emptyHash), new Uint8Array(0));
  } finally {
    await cleanup(dir);
  }
});
