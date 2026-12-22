import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type BlobStore,
  type CredentialSource,
  type FileStore,
  type ImportFinding,
  openBlobStore,
  openFiles,
  StoreRegistry,
} from "../src/core.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { type Azurite, startAzurite } from "./helpers/azurite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";
import type { IHttpClient } from "@azure/storage-blob";

const text = (value: string) => new TextEncoder().encode(value);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function collect(findings: AsyncIterable<ImportFinding>) {
  const out: ImportFinding[] = [];
  for await (const finding of findings) out.push(finding);
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const kinds = (findings: ImportFinding[]) => findings.map((f) => `${f.kind}:${f.key}`);

function imported(findings: ImportFinding[]) {
  return findings.map((finding) => {
    assert.equal(finding.kind, "imported", JSON.stringify(finding));
    return finding.kind === "imported" ? finding.entry : (undefined as never);
  });
}

const dirs: string[] = [];
after(() => cleanup(...dirs));

describe("file store over a real folder", () => {
  async function setup() {
    const dir = await tempDir("files-import-stores-");
    dirs.push(dir);
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(fileAdapter)
      .open(pathToFileURL(dir).href);
    const held = await store.put(text("held blob"));
    const files = openFiles(store);
    return { dir, store, files, held };
  }

  const bodies: Record<string, string> = {
    "photos/a.txt": "ay",
    "photos/2024/b.txt": "bee",
    "photos/2024/deep/c.bin": "sea sea",
    "docs/d.md": "dee",
    top: "top",
  };

  async function plant(dir: string) {
    for (const [key, body] of Object.entries(bodies)) {
      await mkdir(join(dir, key, ".."), { recursive: true });
      await writeFile(join(dir, key), body);
    }
  }

  const snapshot = async (dir: string) =>
    Promise.all(
      Object.keys(bodies).map(async (key) => {
        const info = await stat(join(dir, key));
        return [key, await readFile(join(dir, key), "utf8"), info.mtimeMs, info.size];
      }),
    );

  it("plans, then imports a prefix by name and leaves the originals alone", async () => {
    const { dir, store, files, held } = await setup();
    await plant(dir);
    const before = await snapshot(dir);
    const keys = ["photos/2024/b.txt", "photos/2024/deep/c.bin", "photos/a.txt"];

    const planned = await collect(files.importOriginals({ prefix: "photos/", dryRun: true }));
    assert.deepEqual(
      planned,
      keys.map((key) => ({ kind: "planned", key, size: (bodies[key] ?? "").length })),
    );
    assert.deepEqual(await readdir(join(dir, "sha256")), [held]);
    for (const key of keys) assert.equal(await files.latest(key), undefined);
    assert.equal(await store.has(sha("bee")), false);

    const entries = imported(await collect(files.importOriginals({ prefix: "photos/" })));
    assert.deepEqual(
      entries.map((e) => [e.name, e.hash, e.size]),
      keys.map((key) => [key, sha(bodies[key] ?? ""), (bodies[key] ?? "").length]),
    );
    for (const entry of entries) {
      assert.equal((await files.latest(entry.name ?? ""))?.id, entry.id);
      assert.equal(new TextDecoder().decode(await store.get(entry.hash)), bodies[entry.name ?? ""]);
    }
    assert.equal(await files.latest("docs/d.md"), undefined);
    assert.equal(await files.latest("top"), undefined);
    assert.equal(await store.has(sha("dee")), false);
    assert.deepEqual(await snapshot(dir), before);
  });

  it("imports with concurrency 2", async () => {
    const { dir, files } = await setup();
    await plant(dir);
    const entries = imported(await collect(files.importOriginals({ prefix: "", concurrency: 2 })));
    assert.deepEqual(
      entries.map((e) => e.name),
      ["docs/d.md", "photos/2024/b.txt", "photos/2024/deep/c.bin", "photos/a.txt", "top"],
    );
    assert.deepEqual(
      entries.map((e) => e.hash),
      entries.map((e) => sha(bodies[e.name ?? ""] ?? "")),
    );
  });

  it("carries on after an interruption without repeating finished files", async () => {
    const { dir, files } = await setup();
    await plant(dir);
    const keys = Object.keys(bodies).sort();
    const controller = new AbortController();
    const first: Record<string, string> = {};
    try {
      for await (const finding of files.importOriginals({
        prefix: "",
        concurrency: 1,
        signal: controller.signal,
      })) {
        if (finding.kind === "imported") {
          first[finding.key] = finding.entry.id;
          controller.abort();
        }
      }
    } catch {
      // the abort may end the run with an error
    }
    const done = Object.keys(first);
    assert.ok(done.length >= 1 && done.length < keys.length, JSON.stringify(done));

    const second = await collect(files.importOriginals({ prefix: "", concurrency: 1 }));
    assert.deepEqual(
      kinds(second),
      keys.map((key) => `${key in first ? "skipped" : "imported"}:${key}`),
    );
    for (const finding of second)
      if (finding.kind === "skipped") assert.equal(finding.id, first[finding.key]);
    for (const key of keys) {
      const all = [];
      for await (const entry of files.byName(key)) all.push(entry);
      assert.equal(all.length, 1, key);
    }
  });

  it("reports an unreadable file and a key too long to be a name, and imports the rest", async (t) => {
    const { dir, files } = await setup();
    await plant(dir);
    const long = "a".repeat(250);
    await writeFile(join(dir, long), "long");
    // Neither root nor Windows is refused by a file mode.
    const locked = process.platform !== "win32" && process.getuid?.() !== 0;
    if (locked) {
      await writeFile(join(dir, "locked"), "secret");
      await chmod(join(dir, "locked"), 0o000);
      t.after(() => chmod(join(dir, "locked"), 0o600));
    }
    const findings = await collect(files.importOriginals({ prefix: "" }));
    const failed = findings.filter((f) => f.kind === "failed").map((f) => f.key);
    assert.deepEqual(failed, locked ? [long, "locked"] : [long]);
    const longFailure = findings.find((f) => f.key === long);
    assert.ok(longFailure?.kind === "failed");
    assert.equal(longFailure.error.kind, "invalid_input");
    assert.equal(longFailure.error.details?.reason, "too_long");
    assert.deepEqual(
      imported(findings.filter((f) => f.kind !== "failed")).map((e) => e.name),
      Object.keys(bodies).sort(),
    );
  });

  it("brings in a file whose name holds a backslash beside the others", {
    skip: process.platform === "win32",
  }, async () => {
    const { dir, files } = await setup();
    await mkdir(join(dir, "p"), { recursive: true });
    await writeFile(join(dir, "p", "a.txt"), "a");
    await writeFile(join(dir, "p", "b\\c.txt"), "b");
    await writeFile(join(dir, "p", "z.txt"), "z");
    const findings = await collect(files.importOriginals({ prefix: "p/" }));
    assert.deepEqual(findings.map((f) => [f.key, f.kind]).sort(), [
      ["p/a.txt", "imported"],
      ["p/b\\c.txt", "imported"],
      ["p/z.txt", "imported"],
    ]);
    const entry = imported(findings).find((e) => e.name === "p/b\\c.txt");
    assert.ok(entry);
    assert.equal(await readFile(join(dir, "p", "b\\c.txt"), "utf8"), "b");
  });
});

describe("s3 against the stub", () => {
  it("brings in objects with their content type and metadata by server-side copy", async () => {
    const stub = createS3Stub("aws");
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter(
      createS3Adapter({ requestHandler: stub }),
    );
    registry.registerCredentialSource({
      name: "keys",
      resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
    });
    const store = await registry.open("s3://bucket/grove");
    const files = openFiles(store);
    stub.plant("in/a.png", text("png bytes"), {
      contentType: "image/png",
      metadata: { owner: "me" },
    });
    stub.plant("in/sub/b.txt", text("bee"), { contentType: "text/plain" });
    stub.plant("out/c.txt", text("sea"));
    const before = [...stub.objects.entries()].map(([k, o]) => [k, o.etag]);

    const entries = imported(await collect(files.importOriginals({ prefix: "in/" })));
    assert.deepEqual(
      entries.map((e) => [e.name, e.hash, e.size, e.contentType, e.metadata]),
      [
        ["in/a.png", sha("png bytes"), 9, "image/png", { owner: "me" }],
        ["in/sub/b.txt", sha("bee"), 3, "text/plain", undefined],
      ],
    );
    assert.equal(stub.calls("CopyObject").length, 2);
    const blobs = entries.map((e) => `grove/sha256/${e.hash}`);
    for (const blob of blobs) assert.ok(stub.objects.has(blob), blob);
    const written = [...stub.calls("PutObject"), ...stub.calls("UploadPart")];
    assert.deepEqual(
      written.filter((r) => r.key.startsWith("grove/sha256/")),
      [],
    );
    assert.deepEqual(
      [...stub.objects.entries()]
        .filter(([k]) => !k.startsWith("grove/"))
        .map(([k, o]) => [k, o.etag]),
      before,
    );
    assert.deepEqual(new TextDecoder().decode(await store.get(sha("bee"))), "bee");
    assert.equal((await files.latest("in/a.png"))?.id, entries[0]?.id);
    assert.equal(await files.latest("out/c.txt"), undefined);
  });

  it("brings in an object over CopyObject's limit by a multipart copy, uploading nothing", async () => {
    const stub = createS3Stub("aws");
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter(
      createS3Adapter({ requestHandler: stub, copyMaxBytes: 4, copyPartBytes: 4 }),
    );
    registry.registerCredentialSource({
      name: "keys",
      resolve: async () => ({ kind: "key", id: "AKIASTUBKEYID0123456", secret: "stub-secret" }),
    });
    const store = await registry.open("s3://bucket/grove");
    const files = openFiles(store);
    stub.plant("in/big.bin", text("larger than four"), { contentType: "video/mp4" });
    stub.plant("in/small", text("tiny"));
    const entries = imported(await collect(files.importOriginals({ prefix: "in/" })));
    assert.deepEqual(
      entries.map((e) => [e.name, e.hash, e.size, e.contentType]),
      [
        ["in/big.bin", sha("larger than four"), 16, "video/mp4"],
        ["in/small", sha("tiny"), 4, "application/octet-stream"],
      ],
    );
    assert.equal(stub.calls("UploadPartCopy").length, 4);
    assert.equal(stub.calls("CopyObject").length, 1);
    const written = [...stub.calls("PutObject"), ...stub.calls("UploadPart")];
    assert.deepEqual(
      written.filter((r) => r.key.startsWith("grove/sha256/")),
      [],
    );
    assert.equal(
      new TextDecoder().decode(await store.get(sha("larger than four"))),
      "larger than four",
    );
    assert.ok(stub.objects.has("in/big.bin"));
  });
});

describe("az against Azurite", () => {
  let azurite: Azurite;
  before(
    async () => {
      azurite = await startAzurite();
    },
    { timeout: 90_000 },
  );
  after(() => azurite?.stop());

  const key = (accountKey: string): CredentialSource => ({
    name: "azurite-key",
    resolve: async () => ({ kind: "accountKey", accountKey }),
  });

  async function open(container: string, httpClient?: IHttpClient): Promise<BlobStore> {
    const { account, accountKey, endpoint, service } = azurite;
    await service.getContainerClient(container).createIfNotExists();
    return new StoreRegistry({ builtIns: false })
      .registerAdapter(createAzAdapter(httpClient))
      .registerCredentialSource(key(accountKey))
      .open(`az://${account}/${container}/media?endpoint=${encodeURIComponent(endpoint)}`);
  }

  const upload = (container: string, name: string, body: string, options = {}) =>
    azurite.service
      .getContainerClient(container)
      .getBlockBlobClient(name)
      .uploadData(text(body), options);

  it("brings in blobs with content type and metadata, and a second run skips them", async () => {
    const store = await open("import");
    const files: FileStore = openFiles(store);
    await upload("import", "in/a.png", "png bytes", {
      blobHTTPHeaders: { blobContentType: "image/png" },
      metadata: { owner: "me" },
    });
    await upload("import", "in/b.txt", "bee", {
      blobHTTPHeaders: { blobContentType: "text/plain" },
    });
    await upload("import", "out/c.txt", "sea");

    const first = imported(await collect(files.importOriginals({ prefix: "in/" })));
    assert.deepEqual(
      first.map((e) => [e.name, e.hash, e.size, e.contentType, e.metadata]),
      [
        ["in/a.png", sha("png bytes"), 9, "image/png", { owner: "me" }],
        ["in/b.txt", sha("bee"), 3, "text/plain", undefined],
      ],
    );
    assert.equal(new TextDecoder().decode(await store.get(sha("png bytes"))), "png bytes");
    assert.equal(new TextDecoder().decode(await store.get(sha("bee"))), "bee");
    assert.equal(await files.latest("out/c.txt"), undefined);

    const second = await collect(files.importOriginals({ prefix: "in/" }));
    assert.deepEqual(second, [
      { kind: "skipped", key: "in/a.png", id: first[0]?.id },
      { kind: "skipped", key: "in/b.txt", id: first[1]?.id },
    ]);
  });

  it("reports an original overwritten between its read and the copy, and does not name it", async () => {
    let swap: (() => Promise<unknown>) | undefined;
    const httpClient: IHttpClient = {
      async sendRequest(request) {
        const pending = request.headers.get("x-ms-copy-source") ? swap : undefined;
        if (pending) {
          swap = undefined;
          await pending();
        }
        const body = request.body;
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers.rawHeaders(),
          ...(body === undefined || body === null ? {} : { body: body as string | Uint8Array }),
          signal: (request.abortSignal as AbortSignal | undefined) ?? null,
        });
        const headers = request.headers.clone();
        for (const name of Object.keys(request.headers.rawHeaders())) headers.remove(name);
        for (const [name, value] of response.headers) headers.set(name, value);
        if (request.method === "GET" && !request.url.includes("comp=") && response.body) {
          const readableStreamBody = Readable.fromWeb(response.body as never);
          readableStreamBody.on("error", () => {});
          return { request, headers, status: response.status, readableStreamBody };
        }
        return { request, headers, status: response.status, bodyAsText: await response.text() };
      },
    };
    const store = await open("race", httpClient);
    const files = openFiles(store);
    await upload("race", "r/one", "before");
    swap = () => upload("race", "r/one", "after, and longer");
    const findings = await collect(files.importOriginals({ prefix: "r/" }));
    assert.deepEqual(findings, [{ kind: "changed", key: "r/one" }]);
    assert.equal(await files.latest("r/one"), undefined);
    assert.equal(await store.has(sha("before")), false);

    const again = imported(await collect(files.importOriginals({ prefix: "r/" })));
    assert.equal(again[0]?.hash, sha("after, and longer"));
  });
});

describe("gs against the stub", () => {
  it("brings in objects with content type and metadata by rewrite, uploading no blob", async (t) => {
    const stub = await gsStub(t);
    const credential = {
      kind: "serviceAccount" as const,
      projectId: "gs-tests",
      clientEmail: "test@example.invalid",
      privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ format: "pem", type: "pkcs8" })
        .toString(),
    };
    const store = await openBlobStore("gs://my-bucket/pre", {
      adapters: [stub.adapter],
      credentialSources: [{ name: "gs", resolve: async () => credential }],
    });
    const files = openFiles(store);
    stub.plantOriginal("in/a.png", text("png bytes"), {
      contentType: "image/png",
      metadata: { owner: "me" },
    });
    stub.plantOriginal("in/b.txt", text("bee"), { contentType: "text/plain" });
    stub.plantOriginal("out/c.txt", text("sea"));
    const created = stub.stats.created;

    const entries = imported(await collect(files.importOriginals({ prefix: "in/" })));
    assert.deepEqual(
      entries.map((e) => [e.name, e.hash, e.size, e.contentType, e.metadata]),
      [
        ["in/a.png", sha("png bytes"), 9, "image/png", { owner: "me" }],
        ["in/b.txt", sha("bee"), 3, "text/plain", undefined],
      ],
    );
    assert.deepEqual(stub.knobs.rewrites.map((r) => [r.from, r.to]).sort(), [
      ["in/a.png", `pre/sha256/${sha("png bytes")}`],
      ["in/b.txt", `pre/sha256/${sha("bee")}`],
    ]);
    assert.equal(stub.stats.created, created);
    assert.deepEqual(
      stub.knobs.partUploads.filter((name) => name.includes("sha256/")),
      [],
    );
    assert.equal(new TextDecoder().decode(await store.get(sha("bee"))), "bee");
    assert.equal(await files.latest("out/c.txt"), undefined);
  });
});
