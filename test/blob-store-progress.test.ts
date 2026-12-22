import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type BlobStore,
  type CredentialAnswer,
  type CredentialSource,
  openBlobStore,
  type StoreAdapter,
  StoreError,
  StoreRegistry,
  type TransferProgress,
} from "../src/blob-store.ts";
import { createAzAdapter } from "../src/blob-store-az.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { createGsAdapter } from "../src/blob-store-gs.ts";
import { httpsAdapter } from "../src/blob-store-https.ts";
import { createS3Adapter } from "../src/blob-store-s3.ts";
import { azStub } from "./helpers/az-stub.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { gsStub } from "./helpers/gs-stub.ts";
import { createS3Stub } from "./helpers/s3-stub.ts";

const MIB = 1024 * 1024;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function data(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

const chunked = (bytes: Uint8Array, size = 64 * 1024) => {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
};

const drain = async (stream: ReadableStream<Uint8Array>) =>
  new Uint8Array(await new Response(stream).arrayBuffer());

function recorder() {
  const events: TransferProgress[] = [];
  const times: number[] = [];
  return {
    events,
    times,
    onProgress: (p: TransferProgress) => {
      events.push({ ...p });
      times.push(Date.now());
    },
  };
}

/** The rules every transfer follows; `totalOnEveryCall` is true for puts of a known size. */
function check(
  events: TransferProgress[],
  size: number,
  options: { totalOnEveryCall?: boolean; skipped?: boolean } = {},
) {
  assert.ok(events.length >= 1, "onProgress was never called");
  let previous = 0;
  events.forEach((event, i) => {
    assert.ok(event.bytes >= previous, `bytes went down at call ${i}`);
    previous = event.bytes;
    if (event.total !== undefined) assert.ok(event.bytes <= event.total, "bytes passed total");
    if (options.totalOnEveryCall) assert.equal(event.total, size, `no total at call ${i}`);
    if (i < events.length - 1) assert.notEqual(event.skipped, true, "skipped before the end");
  });
  const last = events[events.length - 1];
  assert.equal(last?.bytes, size);
  assert.equal(last?.total, size);
  if (options.skipped) assert.equal(last?.skipped, true);
  else assert.notEqual(last?.skipped, true);
}

const KEY_ID = "AKIASTUBKEYID0123456";
const SECRET = "stub/Secret+Key/ThatMustNeverAppear0123456789";
const keySource: CredentialSource = {
  name: "keys",
  resolve: async () => ({ kind: "key", id: KEY_ID, secret: SECRET }),
};
const account: CredentialAnswer = {
  kind: "accountKey",
  accountKey: Buffer.alloc(32, 42).toString("base64"),
  identity: "alice",
};
const serviceAccount = {
  kind: "serviceAccount" as const,
  projectId: "gs-tests",
  clientEmail: "test@example.invalid",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString(),
};
const publicKey = createPublicKey(serviceAccount.privateKey)
  .export({ format: "pem", type: "spki" })
  .toString();
const answering = (answer: CredentialAnswer): CredentialSource => ({
  name: "test",
  resolve: async () => answer,
});

type Kind = "memory" | "file" | "s3" | "r2" | "az" | "gs";
const KINDS: Kind[] = ["memory", "file", "s3", "r2", "az", "gs"];
const HELD: Kind[] = ["file", "s3", "r2", "az", "gs"];

async function openStore(kind: Kind, t: TestContext): Promise<BlobStore> {
  switch (kind) {
    case "memory":
      return openBlobStore("memory:");
    case "file": {
      const dir = await tempDir("progress-store");
      t.after(() => cleanup(dir));
      return openBlobStore(pathToFileURL(dir).href);
    }
    case "s3":
    case "r2": {
      const registry = new StoreRegistry({ builtIns: false })
        .registerAdapter(
          createS3Adapter({ requestHandler: createS3Stub(kind === "r2" ? "r2" : "aws") }),
        )
        .registerCredentialSource(keySource);
      return registry.open(
        kind === "r2"
          ? "s3://bucket/pre/fix?endpoint=https://acct.r2.cloudflarestorage.com&region=auto"
          : "s3://bucket/pre/fix",
      );
    }
    case "az": {
      const stub = await azStub(t);
      return openBlobStore("az://account/container/pre", {
        adapters: [createAzAdapter(stub.transport)],
        credentialSources: [answering(account)],
      });
    }
    case "gs": {
      const { adapter, knobs } = await gsStub(t);
      knobs.publicKeys.set(serviceAccount.clientEmail, publicKey);
      return openBlobStore("gs://my-bucket/pre", {
        adapters: [adapter],
        credentialSources: [answering(serviceAccount)],
      });
    }
  }
}

async function scratch(t: TestContext) {
  const dir = await tempDir("progress-files");
  t.after(() => cleanup(dir));
  return dir;
}

for (const kind of KINDS) {
  for (const size of [0, 3 * MIB]) {
    const bytes = data(size, size + 1);
    const hash = sha(bytes);
    const label = `${kind} with ${size === 0 ? "an empty blob" : "a 3 MiB blob"}`;

    test(`${label}: putStream reports bytes moved and the known total, ending at the size`, async (t) => {
      const store = await openStore(kind, t);
      const { events, onProgress } = recorder();
      await store.putStream(hash, chunked(bytes), { size, onProgress });
      check(events, size, { totalOnEveryCall: true });
      assert.deepEqual(await store.get(hash), bytes);
    });

    test(`${label}: putFile reports bytes moved and the known total, ending at the size`, async (t) => {
      const store = await openStore(kind, t);
      const path = join(await scratch(t), "in");
      await writeFile(path, bytes);
      const { events, onProgress } = recorder();
      assert.equal(await store.putFile(path, { onProgress }), hash);
      check(events, size, { totalOnEveryCall: true });
      assert.deepEqual(await store.get(hash), bytes);
    });

    test(`${label}: put of bytes reports the known total on every call`, async (t) => {
      const store = await openStore(kind, t);
      const { events, onProgress } = recorder();
      assert.equal(await store.put(bytes, { onProgress }), hash);
      check(events, size, { totalOnEveryCall: true });
      assert.deepEqual(await store.get(hash), bytes);
    });

    test(`${label}: put of a stream of unknown size gives the total on the last call`, async (t) => {
      const store = await openStore(kind, t);
      const { events, onProgress } = recorder();
      assert.equal(await store.put(chunked(bytes), { onProgress }), hash);
      check(events, size);
      assert.ok(
        events.slice(0, -1).every((e) => e.total === undefined),
        "a total came before the last call",
      );
      assert.deepEqual(await store.get(hash), bytes);
    });

    test(`${label}: getStream reports bytes read and gives the total on the last call`, async (t) => {
      const store = await openStore(kind, t);
      await store.put(bytes);
      const { events, onProgress } = recorder();
      assert.deepEqual(await drain(await store.getStream(hash, { onProgress })), bytes);
      check(events, size);
      assert.ok(
        events.slice(0, -1).every((e) => e.total === undefined),
        "a total came before the last call",
      );
    });

    test(`${label}: getFile reports bytes written and ends at the size`, async (t) => {
      const store = await openStore(kind, t);
      await store.put(bytes);
      const path = join(await scratch(t), "out");
      const { events, onProgress } = recorder();
      await store.getFile(hash, path, { onProgress });
      check(events, size);
      assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
    });

    test(`${label}: blob(hash).stream and .file take onProgress`, async (t) => {
      const store = await openStore(kind, t);
      await store.put(bytes);
      const streamed = recorder();
      assert.deepEqual(await drain(await store.blob(hash).stream(streamed)), bytes);
      check(streamed.events, size);
      const path = join(await scratch(t), "out");
      const filed = recorder();
      await store.blob(hash).file(path, filed);
      check(filed.events, size);
      assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
    });
  }
}

for (const kind of ["s3", "r2", "az", "gs"] as const) {
  test(`${kind} reports a blob above the multipart threshold from putStream, putFile and put`, async (t) => {
    const store = await openStore(kind, t);
    const size = 24 * MIB + 5;
    const bytes = data(size, 9);
    const hash = sha(bytes);
    const path = join(await scratch(t), "in");
    await writeFile(path, bytes);
    const viaStream = recorder();
    await store.putStream(hash, chunked(bytes, MIB), { size, onProgress: viaStream.onProgress });
    check(viaStream.events, size, { totalOnEveryCall: true });
    assert.deepEqual(await store.get(hash), bytes);
    const other = data(size, 10);
    const viaFile = recorder();
    await writeFile(path, other);
    await store.putFile(path, { onProgress: viaFile.onProgress });
    check(viaFile.events, size, { totalOnEveryCall: true });
    const viaPut = recorder();
    const third = data(size, 11);
    await store.put(third, { onProgress: viaPut.onProgress });
    check(viaPut.events, size, { totalOnEveryCall: true });
    assert.deepEqual(await store.get(sha(third)), third);
  });
}

for (const kind of HELD) {
  const bytes = data(2 * MIB + 3, 4);
  const hash = sha(bytes);
  const held = { bytes: bytes.length, total: bytes.length, skipped: true };

  const expectHeld = (events: TransferProgress[]) => {
    check(events, bytes.length, { skipped: true });
    assert.deepEqual(events[events.length - 1], held);
    if (kind === "file") assert.equal(events.length, 1, "bytes moved for a held blob");
  };

  test(`${kind} reports a held blob as skipped from putStream`, async (t) => {
    const store = await openStore(kind, t);
    await store.put(bytes);
    const { events, onProgress } = recorder();
    await store.putStream(hash, chunked(bytes), { size: bytes.length, onProgress });
    expectHeld(events);
  });

  test(`${kind} reports a held blob as skipped from putFile`, async (t) => {
    const store = await openStore(kind, t);
    await store.put(bytes);
    const path = join(await scratch(t), "in");
    await writeFile(path, bytes);
    const { events, onProgress } = recorder();
    await store.putFile(path, { onProgress });
    expectHeld(events);
  });

  test(`${kind} reports a held blob as skipped from put of bytes`, async (t) => {
    const store = await openStore(kind, t);
    await store.put(bytes);
    const { events, onProgress } = recorder();
    await store.put(bytes, { onProgress });
    expectHeld(events);
  });
}

test("memory writes a held blob again, so its last call is a plain transfer", async () => {
  const store = await openBlobStore("memory:");
  const bytes = data(MIB, 5);
  await store.put(bytes);
  const { events, onProgress } = recorder();
  await store.put(bytes, { onProgress });
  check(events, bytes.length, { totalOnEveryCall: true });
});

test("https getStream and getFile report bytes read and the total on the last call", async (t) => {
  const bytes = data(3 * MIB, 6);
  const hash = sha(bytes);
  const fetchStub = (async () => new Response(bytes, { status: 200 })) as typeof fetch;
  const registry = new StoreRegistry({ builtIns: false, fetch: fetchStub }).registerAdapter(
    httpsAdapter,
  );
  const store = await registry.open("https://media.example.test/base/");
  const streamed = recorder();
  assert.deepEqual(await drain(await store.getStream(hash, streamed)), bytes);
  check(streamed.events, bytes.length);
  const path = join(await scratch(t), "out");
  const filed = recorder();
  await store.getFile(hash, path, filed);
  check(filed.events, bytes.length);
  assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
});

test("a getFile that resumes a cut body carries on from the byte it reached", async (t) => {
  const bytes = data(3 * MIB, 7);
  const hash = sha(bytes);
  const cutAt = MIB + 123;
  const offsets: number[] = [];
  const adapter: StoreAdapter = {
    scheme: fileAdapter.scheme,
    async open(uri, context) {
      const backend = await fileAdapter.open(uri, context);
      const { getRange } = backend;
      assert.ok(getRange);
      return {
        ...backend,
        getRange(hashOf, range, options) {
          offsets.push(range.offset);
          return getRange.call(backend, hashOf, range, options);
        },
        async getStream(hashOf, options) {
          assert.ok(backend.getStream);
          const whole = await backend.getStream(hashOf, options);
          let sent = 0;
          const reader = whole.getReader();
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (sent >= cutAt) {
                void reader.cancel().catch(() => {});
                return controller.error(new StoreError("unavailable", "cut"));
              }
              const { done, value } = await reader.read();
              if (done) return controller.close();
              const piece = value.subarray(0, cutAt - sent);
              sent += piece.length;
              controller.enqueue(piece);
            },
          });
        },
      };
    },
  };
  const dir = await scratch(t);
  const store = await openBlobStore(pathToFileURL(join(dir, "store")).href, {
    adapters: [adapter],
  });
  await store.put(bytes);
  const path = join(dir, "out");
  const { events, onProgress } = recorder();
  await store.getFile(hash, path, { onProgress });
  assert.ok(offsets.length > 0, "the read never resumed");
  assert.ok(offsets[0] !== undefined && offsets[0] > 0 && offsets[0] <= cutAt);
  check(events, bytes.length);
  assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
});

test("a putStream that writes without reading the source and resolves nothing is not skipped", async (t) => {
  const empty = new Uint8Array(0);
  const adapter: StoreAdapter = {
    scheme: fileAdapter.scheme,
    async open(uri, context) {
      const backend = await fileAdapter.open(uri, context);
      const { putStream } = backend;
      assert.ok(putStream);
      return {
        ...backend,
        async putStream(hashOf, _source, options) {
          await putStream.call(backend, hashOf, () => new Blob([empty]).stream(), options);
        },
      };
    },
  };
  const dir = await scratch(t);
  const store = await openBlobStore(pathToFileURL(join(dir, "store")).href, {
    adapters: [adapter],
  });
  const { events, onProgress } = recorder();
  await store.putStream(sha(empty), new Blob([empty]).stream(), { size: 0, onProgress });
  check(events, 0);
});

for (const kind of ["memory", "file"] as const) {
  const bytes = data(2 * MIB, 8);
  const hash = sha(bytes);
  const failures: [string, () => never | Promise<never>][] = [
    [
      "throws",
      () => {
        throw new Error("callback broke");
      },
    ],
    ["rejects", () => Promise.reject(new Error("callback rejected"))],
  ];
  for (const [how, react] of failures) {
    test(`${kind}: a callback that ${how} leaves putStream and getFile intact and is called once`, async (t) => {
      const store = await openStore(kind, t);
      let puts = 0;
      await store.putStream(hash, chunked(bytes), {
        size: bytes.length,
        onProgress: () => {
          puts++;
          return react() as never;
        },
      });
      assert.equal(puts, 1);
      assert.deepEqual(await store.get(hash), bytes);
      let gets = 0;
      const path = join(await scratch(t), "out");
      await store.getFile(hash, path, {
        onProgress: () => {
          gets++;
          return react() as never;
        },
      });
      assert.equal(gets, 1);
      assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
      await new Promise((resolve) => setImmediate(resolve));
    });
  }
}

test("a large blob gets at most one call per 100 ms, plus the first and the last", async (t) => {
  const store = await openBlobStore("memory:");
  const chunk = data(4096, 3);
  const count = 4000;
  const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
  const hasher = createHash("sha256");
  for (let i = 0; i < count; i++) hasher.update(chunk);
  const hash = hasher.digest("hex");
  const size = chunk.length * count;
  let sent = 0;
  const source = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (sent >= count) return controller.close();
        if (sent++ % 4 === 0) await pause();
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 0 },
  );
  const spaced = (
    r: ReturnType<typeof recorder>,
    started: number,
    chunks: number,
    least: number,
  ) => {
    const elapsed = Date.now() - started;
    assert.ok(chunks >= least, `${chunks} chunks`);
    assert.ok(elapsed >= 1000, `the transfer took only ${elapsed} ms`);
    assert.ok(r.events.length >= 2, "expected a first and a last call");
    assert.ok(r.events.length <= elapsed / 100 + 3, `${r.events.length} calls in ${elapsed} ms`);
    for (let i = 1; i < r.times.length - 1; i++) {
      const gap = (r.times[i] ?? 0) - (r.times[i - 1] ?? 0);
      assert.ok(gap >= 90, `calls ${i - 1} and ${i} were ${gap} ms apart`);
    }
  };
  const writing = recorder();
  let started = Date.now();
  await store.putStream(hash, source, { size, onProgress: writing.onProgress });
  check(writing.events, size, { totalOnEveryCall: true });
  spaced(writing, started, sent, 2000);
  const big = await openStore("file", t);
  const whole = data(16 * MIB, 13);
  const wholeHash = sha(whole);
  await big.put(whole);
  const reading = recorder();
  started = Date.now();
  const read = await big.getStream(wholeHash, { onProgress: reading.onProgress });
  let total = 0;
  let parts = 0;
  for await (const part of read) {
    total += part.length;
    parts++;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(total, whole.length);
  check(reading.events, whole.length);
  spaced(reading, started, parts, 100);
});

test("calls without onProgress behave as before", async (t) => {
  for (const kind of ["memory", "file"] as const) {
    const store = await openStore(kind, t);
    const bytes = data(MIB, 12);
    const hash = sha(bytes);
    assert.equal(await store.put(bytes), hash);
    assert.equal(await store.put(chunked(bytes)), hash);
    await store.putStream(hash, chunked(bytes), { size: bytes.length });
    assert.deepEqual(await drain(await store.getStream(hash)), bytes);
    const path = join(await scratch(t), "out");
    await store.getFile(hash, path);
    assert.deepEqual(new Uint8Array(await readFile(path)), bytes);
  }
});
