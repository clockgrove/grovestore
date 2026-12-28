import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  BlobServiceClient,
  type IHttpClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import { type CredentialSource, StoreError, StoreRegistry } from "../src/blob-store.ts";
import { azAdapter, createAzAdapter } from "../src/blob-store-az.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import {
  assertEraseLeavesNothing,
  assertShareExpires,
  livePrefix,
  liveSkip,
} from "./helpers/live.ts";

// A live Azure Blob container, named by AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_CONTAINER and
// AZURE_STORAGE_KEY. The release suite sets them; without them every test here skips. Each run writes
// only under its own prefix and removes it.
const VARIABLES = ["AZURE_STORAGE_ACCOUNT", "AZURE_STORAGE_CONTAINER", "AZURE_STORAGE_KEY"];
const skip = liveSkip(VARIABLES, "a live Azure Blob container");

const account = process.env.AZURE_STORAGE_ACCOUNT ?? "";
const container = process.env.AZURE_STORAGE_CONTAINER ?? "";
const prefix = livePrefix();

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const accountKey = process.env.AZURE_STORAGE_KEY;
    if (!accountKey) return undefined;
    return { kind: "accountKey", accountKey };
  },
};

const uriFor = (sub: string) => `az://${account}/${container}/${prefix}/${sub}`;

const openStore = (sub: string) =>
  new StoreRegistry({ builtIns: false })
    .registerAdapter(azAdapter)
    .registerCredentialSource(fromEnvironment)
    .open(uriFor(sub));

let containerClient: ReturnType<BlobServiceClient["getContainerClient"]> | undefined;

before(() => {
  if (skip) return;
  const service = new BlobServiceClient(
    `https://${account}.blob.core.windows.net`,
    new StorageSharedKeyCredential(account, process.env.AZURE_STORAGE_KEY ?? ""),
  );
  containerClient = service.getContainerClient(container);
});

async function namesUnderPrefix(client: NonNullable<typeof containerClient>): Promise<string[]> {
  const names: string[] = [];
  for await (const blob of client.listBlobsFlat({ prefix: `${prefix}/` })) names.push(blob.name);
  return names;
}

// Runs after every test, passed or failed: deletes each blob under this run's prefix, then fails if
// any is still listed there.
after(async () => {
  const client = containerClient;
  if (!client) return;
  for (const name of await namesUnderPrefix(client)) {
    await client.deleteBlob(name, { deleteSnapshots: "include" });
  }
  const left = await namesUnderPrefix(client);
  assert.deepEqual(left, [], `blobs left under ${prefix}/ after cleanup`);
});

const put = async (name: string, bytes: Uint8Array) => {
  await (containerClient as NonNullable<typeof containerClient>)
    .getBlockBlobClient(name)
    .uploadData(bytes);
};

test("the store suite passes the az adapter against a live Azure Blob container", {
  skip,
}, async (t) => {
  const report = await runStoreSuite({
    adapter: azAdapter,
    uri: uriFor("suite"),
    credentialSources: [fromEnvironment],
    place: async (hash, bytes) => {
      await put(`${prefix}/suite/sha256/${hash}`, bytes);
    },
  });
  const detail = report.checks
    .map((c) => `${c.name}: ${c.status}${c.error ? ` (${c.error})` : ""}`)
    .join("\n");
  assert.equal(report.passed, true, detail);
  assert.deepEqual(report.skipped, ["put unsupported", "upload link"], detail);
  t.diagnostic(`skipped: ${report.skipped.join(", ")}`);
});

test("a shared link reads the exact bytes from Azure Blob and is refused once it expires", {
  skip,
}, async () => {
  await assertShareExpires(await openStore("share"), 403);
});

test("an erased file is gone by hash, by id and through a link shared before, on Azure Blob", {
  skip,
}, async () => {
  await assertEraseLeavesNothing(await openStore("erase"));
});

function resumeData(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("a paused resumable upload continues with only the missing blocks, then a changed file is refused, on Azure Blob", {
  skip,
}, async () => {
  const PART = 256 * 1024;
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
  const open = () =>
    new StoreRegistry({ builtIns: false })
      .registerAdapter(createAzAdapter(httpClient))
      .registerCredentialSource(fromEnvironment)
      .open(uriFor("resume"));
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
    assert.ok(!token.includes(process.env.AZURE_STORAGE_KEY as string));
    return token;
  };

  const dir = await tempDir("azure-resume");
  try {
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
    assert.deepEqual(await (await openStore("resume")).get(hash), bytes);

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
  } finally {
    await cleanup(dir);
  }
});
