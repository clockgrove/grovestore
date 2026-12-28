import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type CredentialSource, StoreError, StoreRegistry } from "../../src/blob-store.ts";
import { runStoreSuite } from "../../src/blob-store-suite.ts";
import { sha256Hex } from "../../src/sha256.ts";
import { cleanup, tempDir } from "./fixture.ts";
import { pausedToken, uploadBytes } from "./store-fixture.ts";
import { test } from "node:test";
import type { IHttpClient } from "@azure/storage-blob";
import { azAdapter, createAzAdapter } from "../../src/blob-store-az.ts";

interface AzTarget {
  uri: string;
  source: CredentialSource;
  accountKey: string;
  place: (hash: string, bytes: Uint8Array) => Promise<void>;
}

export function liveAzTests(
  provider: string,
  skip: string | false,
  prepare: (sub: string) => Promise<AzTarget>,
) {
  test(`the store suite passes the az adapter against ${provider}`, { skip }, async (t) => {
    const { uri, source, place } = await prepare("suite");
    const report = await runStoreSuite({
      adapter: azAdapter,
      uri,
      credentialSources: [source],
      place,
    });
    const detail = report.checks
      .map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`)
      .join("\n");
    assert.equal(report.passed, true, detail);
    assert.deepEqual(report.skipped, ["put unsupported", "upload link"], detail);
    t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
  });

  test(`a paused resumable upload continues with only the missing blocks, then a changed file is refused, on ${provider}`, {
    skip,
  }, async () => {
    const { uri, source, accountKey } = await prepare("resume");

    const { open, staged, pause } = countedUploads(uri, source, accountKey);
    const dir = await tempDir("azure-resume");
    try {
      const path = join(dir, "file.bin");
      const bytes = uploadBytes(600 * 1024, 1);
      await writeFile(path, bytes);
      const hash = sha256Hex(bytes);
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
        .registerCredentialSource(source)
        .open(uri);
      assert.deepEqual(await reader.get(hash), bytes);

      const second = uploadBytes(600 * 1024, 2);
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
      assert.equal(await store.has(sha256Hex(second)), false);
      assert.equal(await store.has(sha256Hex(changed)), false);
      assert.equal(await (await open()).abandonUpload?.(secondToken), false);
    } finally {
      await cleanup(dir);
    }
  });
}

export function countedUploads(uri: string, source: CredentialSource, accountKey: string) {
  const staged: string[] = [];
  let controller: AbortController | undefined;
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
        if (staged.length === 1) controller?.abort(new Error("paused"));
      }
      return { request, headers, status: response.status, bodyAsText };
    },
  };
  const open = () =>
    new StoreRegistry({ builtIns: false })
      .registerAdapter(createAzAdapter(httpClient))
      .registerCredentialSource(source)
      .open(uri);

  const pause = async (path: string) => {
    staged.length = 0;
    controller = new AbortController();
    const token = await pausedToken(await open(), path, 256 * 1024, controller.signal);
    controller = undefined;
    assert.equal(staged.length, 1);
    JSON.parse(token);
    assert.ok(!token.includes(accountKey));
    return token;
  };

  return { open, staged, pause };
}
