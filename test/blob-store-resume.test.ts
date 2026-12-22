import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  type BlobStore,
  type PartUpload,
  type StoreAdapter,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function data(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

interface Opened {
  store: BlobStore;
  sent: number[];
  parts: PartUpload;
  onSend: { run?: (number: number) => void };
}

async function open(): Promise<Opened> {
  const sent: number[] = [];
  const onSend: Opened["onSend"] = {};
  let parts: PartUpload | undefined;
  const adapter: StoreAdapter = {
    scheme: "memory",
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const inner = backend.parts as PartUpload;
      parts = {
        ...inner,
        async sendPart(hash, id, part, options) {
          sent.push(part.number);
          await inner.sendPart(hash, id, part, options);
          onSend.run?.(part.number);
        },
      };
      return { ...backend, parts };
    },
  };
  const store = await new StoreRegistry({ builtIns: false })
    .registerAdapter(adapter)
    .open("memory://r");
  return { store, sent, parts: parts as PartUpload, onSend };
}

async function withFile<T>(bytes: Uint8Array, run: (path: string, dir: string) => Promise<T>) {
  const dir = await tempDir("resume");
  try {
    const path = join(dir, "file.bin");
    await writeFile(path, bytes);
    return await run(path, dir);
  } finally {
    await cleanup(dir);
  }
}

async function pause(o: Opened, path: string, partSize: number, after: number): Promise<string> {
  let token = "";
  const controller = new AbortController();
  o.onSend.run = (number) => {
    if (number === after) controller.abort(new Error("paused"));
  };
  await assert.rejects(
    o.store.putFile(path, {
      partSize,
      signal: controller.signal,
      onResumeToken: (t) => {
        token = t;
      },
    }),
    /paused/,
  );
  o.onSend.run = undefined;
  return token;
}

test("the token is small JSON without a credential", async () => {
  const bytes = data(2500, 1);
  await withFile(bytes, async (path) => {
    const o = await open();
    const token = await pause(o, path, 1000, 1);
    assert.ok(token.length < 300);
    assert.deepEqual(Object.keys(JSON.parse(token)).sort(), [
      "hash",
      "id",
      "partSize",
      "size",
      "store",
      "v",
    ]);
    const parsed = JSON.parse(token);
    assert.equal(parsed.v, 1);
    assert.equal(parsed.hash, sha(bytes));
    assert.equal(parsed.size, 2500);
    assert.equal(parsed.partSize, 1000);
    assert.equal(parsed.store, o.store.uri);
  });
});

test("a paused upload continues with only the missing parts", async () => {
  const bytes = data(3500, 2);
  await withFile(bytes, async (path) => {
    const o = await open();
    const token = await pause(o, path, 1000, 2);
    assert.deepEqual(o.sent, [1, 2]);
    assert.equal(await o.store.has(sha(bytes)), false);
    o.sent.length = 0;
    const hash = await o.store.putFile(path, { resume: token });
    assert.equal(hash, sha(bytes));
    assert.deepEqual(o.sent, [3, 4]);
    assert.deepEqual(await o.store.get(hash), bytes);
  });
});

test("a continued upload of a stored blob sends nothing", async () => {
  const bytes = data(1500, 3);
  await withFile(bytes, async (path) => {
    const o = await open();
    let token = "";
    await o.store.putFile(path, { partSize: 1000, onResumeToken: (t) => (token = t) });
    o.sent.length = 0;
    assert.equal(await o.store.putFile(path, { resume: token }), sha(bytes));
    assert.deepEqual(o.sent, []);
  });
});

test("a file changed after the pause fails changed and stores nothing", async () => {
  const bytes = data(3000, 4);
  await withFile(bytes, async (path) => {
    const o = await open();
    const token = await pause(o, path, 1000, 1);
    const other = data(3000, 5);
    await writeFile(path, other);
    await assert.rejects(o.store.putFile(path, { resume: token }), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "hash_mismatch");
      assert.equal(error.details.reason, "changed");
      return true;
    });
    assert.equal(await o.store.has(sha(bytes)), false);
    assert.equal(await o.store.has(sha(other)), false);
  });
});

test("a tampered stored part is sent again and the file reads back", async () => {
  const bytes = data(3000, 6);
  await withFile(bytes, async (path) => {
    const o = await open();
    const token = await pause(o, path, 1000, 2);
    const { hash, id } = JSON.parse(token);
    const bad = data(1000, 9);
    await o.parts.sendPart(hash, id, { number: 1, bytes: bad, sha256: sha(bad), md5: "" });
    o.sent.length = 0;
    assert.equal(await o.store.putFile(path, { resume: token }), hash);
    assert.deepEqual(o.sent, [1, 3]);
    assert.deepEqual(await o.store.get(hash), bytes);
  });
});

test("a resume of a held blob removes the upload's parts", async () => {
  const bytes = data(3000, 8);
  await withFile(bytes, async (path) => {
    const o = await open();
    const token = await pause(o, path, 1000, 1);
    const { hash, id } = JSON.parse(token);
    await o.store.put(bytes);
    assert.equal(await o.store.putFile(path, { resume: token, refresh: true }), hash);
    await assert.rejects(
      o.parts.listParts(hash, id),
      (error) => error instanceof StoreError && error.kind === "not_found",
    );
  });
});

test("a resumable put of an empty file stores it", async () => {
  await withFile(new Uint8Array(0), async (path) => {
    const o = await open();
    const hash = await o.store.putFile(path, { onResumeToken: () => {} });
    assert.equal(hash, sha(new Uint8Array(0)));
    assert.deepEqual(await o.store.get(hash), new Uint8Array(0));
  });
});

test("abandonUpload removes the parts", async () => {
  const bytes = data(3000, 7);
  await withFile(bytes, async (path) => {
    const o = await open();
    const token = await pause(o, path, 1000, 1);
    assert.equal(await o.store.abandonUpload?.(token), true);
    await assert.rejects(
      o.store.putFile(path, { resume: token }),
      (error) => error instanceof StoreError && error.kind === "not_found",
    );
  });
});

test("a bad token or one of another store is invalid_input", async () => {
  await withFile(data(10, 1), async (path) => {
    const o = await open();
    for (const resume of ["nope", JSON.stringify({ v: 1 })]) {
      await assert.rejects(o.store.putFile(path, { resume }), (error) => {
        assert.ok(error instanceof StoreError);
        assert.equal(error.kind, "invalid_input");
        assert.equal(error.details.reason, "token");
        return true;
      });
    }
    const token = await pause(o, path, 4, 1);
    const other = await new StoreRegistry({ builtIns: false })
      .registerAdapter(memoryAdapter)
      .open("memory://elsewhere");
    await assert.rejects(
      other.putFile(path, { resume: token }),
      (error) => error instanceof StoreError && error.details.reason === "token",
    );
  });
});

test("describe reports resumable uploads on memory and not on file", async () => {
  const memory = await new StoreRegistry({ builtIns: false })
    .registerAdapter(memoryAdapter)
    .open("memory://d");
  const put = (await memory.describe()).operations.put;
  assert.equal(put.resumes, true);
  assert.equal(put.removesParts, true);
  assert.equal(typeof memory.abandonUpload, "function");
  assert.equal("abandonUpload" in memory.readonly(), false);

  const dir = await tempDir("resume-file");
  try {
    const file = await new StoreRegistry({ builtIns: false })
      .registerAdapter(fileAdapter)
      .open(new URL(`file://${dir.startsWith("/") ? "" : "/"}${dir.replaceAll("\\", "/")}`).href);
    assert.equal((await file.describe()).operations.put.resumes, undefined);
    assert.equal(file.abandonUpload, undefined);
    await writeFile(join(dir, "f"), "x");
    await assert.rejects(
      file.putFile(join(dir, "f"), { onResumeToken: () => {} }),
      (error) => error instanceof StoreError && error.kind === "unsupported",
    );
  } finally {
    await cleanup(dir);
  }
});

test("a plain putFile still works and sends no parts", async () => {
  const bytes = data(500, 8);
  await withFile(bytes, async (path) => {
    const o = await open();
    assert.equal(await o.store.putFile(path), sha(bytes));
    assert.deepEqual(o.sent, []);
  });
});
