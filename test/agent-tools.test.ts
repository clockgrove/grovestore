import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { storeTools } from "../src/agent-tools.ts";
import type { BlobStore, ShareOptions, StoreAdapter } from "../src/blob-store.ts";
import { memoryAdapter } from "../src/blob-store-memory.ts";
import { openBlobStore, StoreError } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const names = (tools: { name: string }[]) => tools.map((t) => t.name);
const tool = (tools: ReturnType<typeof storeTools>, name: string) => {
  const found = tools.find((t) => t.name === name);
  assert.ok(found, name);
  return found;
};

describe("storeTools selection", () => {
  it("reads by default", async () => {
    const store = await openBlobStore("memory:");
    const tools = storeTools(store);
    assert.deepEqual(
      tools.map((t) => t.approval),
      [false, false, false, false],
    );
    assert.deepEqual(names(tools), ["read_blob", "read_range", "check_blob", "list_blobs"]);
  });

  it("adds groups the app turns on, with approval flags", async () => {
    const store = await openBlobStore("memory:");
    const tools = storeTools(store, { put: "approval", remove: true, share: true });
    assert.deepEqual(names(tools), [
      "put_text",
      "put_bytes",
      "read_blob",
      "read_range",
      "check_blob",
      "list_blobs",
      "remove_blob",
    ]);
    assert.equal(tool(tools, "put_text").approval, true);
    assert.equal(tool(tools, "put_bytes").approval, true);
    const removal = storeTools(store, { put: true, remove: "approval" });
    assert.equal(tool(removal, "remove_blob").approval, true);
    assert.equal(tool(removal, "put_text").approval, false);
    assert.equal(tool(tools, "remove_blob").approval, false);
  });

  it("leaves out what the store lacks", async () => {
    const store = (await openBlobStore("memory:")).readonly();
    assert.deepEqual(names(storeTools(store, { put: true, remove: true, share: true })), [
      "read_blob",
      "read_range",
      "check_blob",
      "list_blobs",
    ]);
  });

  it("rejects bad options", async () => {
    const store = await openBlobStore("memory:");
    for (const bad of [{ maxOutputBytes: 10 }, { maxOutputBytes: 1.5 }, { maxShareExpiresInS: 0 }])
      assert.throws(
        () => storeTools(store, bad),
        (e: unknown) => e instanceof StoreError && e.kind === "invalid_input",
      );
  });
});

describe("storeTools calls", () => {
  it("puts and reads small text whole", async () => {
    const store = await openBlobStore("memory:");
    const tools = storeTools(store, { put: true });
    const put = await tool(tools, "put_text").call({ text: "héllo" });
    assert.equal(put.size, 6);
    const read = await tool(tools, "read_blob").call({ hash: put.hash });
    assert.deepEqual(read, { hash: put.hash, size: 6, text: "héllo" });
  });

  it("puts bytes and rejects bad base64", async () => {
    const store = await openBlobStore("memory:");
    const put = tool(storeTools(store, { put: true }), "put_bytes");
    assert.equal((await put.call({ base64: "aGk=" })).size, 2);
    const bad = await put.call({ base64: "a$k=" });
    assert.equal((bad.error as { kind: string }).kind, "invalid_input");
    assert.match((bad.error as { message: string }).message, /base64/);
  });

  it("bounds a large text and says how to read more", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("é".repeat(400));
    const tools = storeTools(store, { maxOutputBytes: 301 });
    const read = await tool(tools, "read_blob").call({ hash });
    assert.equal(read.truncated, true);
    assert.equal(read.shownBytes, 300);
    assert.equal(read.size, 800);
    assert.equal(read.text, "é".repeat(150));
    assert.match(String(read.more), /read_range from offset 300/);
    const range = await tool(tools, "read_range").call({ hash, offset: 300, length: 1000 });
    assert.equal(range.shownBytes, 300);
    assert.equal(range.end, false);
    assert.match(String(range.more), /offset 600/);
    const last = await tool(tools, "read_range").call({ hash, offset: 700 });
    assert.equal(last.end, true);
  });

  it("reads a range that starts or ends inside a character as text", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("é".repeat(400));
    const tools = storeTools(store);
    const mid = await tool(tools, "read_range").call({ hash, offset: 1, length: 50 });
    assert.equal(mid.binary, undefined);
    assert.equal(mid.offset, 2);
    assert.equal(mid.skippedBytes, 1);
    assert.equal(mid.text, "é".repeat(24));
    assert.match(String(mid.more), /offset 50\b/);
    const tiny = await tool(tools, "read_range").call({ hash, offset: 0, length: 1 });
    assert.equal(tiny.text, "");
    assert.doesNotMatch(String(tiny.more), /from offset 0\./);
    assert.match(String(tiny.more), /length of at least 4/);
  });

  it("names the limit when the store cannot read a range", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("a".repeat(500));
    const bare = Object.create(store, { getRangeUnverified: { value: undefined } });
    const tools = storeTools(bare, { maxOutputBytes: 256 });
    assert.ok(!names(tools).includes("read_range"));
    const read = await tool(tools, "read_blob").call({ hash });
    assert.match(String(read.more), /cannot read part of a blob.*256 bytes/);
  });

  it("describes binary instead of showing it", async () => {
    const store = await openBlobStore("memory:");
    const png = new Uint8Array(2000).fill(7);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    const hash = await store.put(png);
    for (const max of [256, 8192]) {
      const tools = storeTools(store, { maxOutputBytes: max });
      const read = await tool(tools, "read_blob").call({ hash });
      assert.equal(read.binary, true);
      assert.equal(read.type, "image/png");
      assert.ok(JSON.stringify(read).length < 300);
    }
  });

  it("checks blobs", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("x");
    const check = tool(storeTools(store), "check_blob");
    assert.equal((await check.call({ hash })).exists, true);
    assert.deepEqual(await check.call({ hash: "0".repeat(64) }), {
      hash: "0".repeat(64),
      exists: false,
    });
  });

  it("lists in pages", async () => {
    const dir = await tempDir("agent-tools-");
    dirs.push(dir);
    const store = await openBlobStore(pathToFileURL(dir).href);
    for (let i = 0; i < 5; i++) await store.put(`blob ${i}`);
    const all: string[] = [];
    for await (const h of store.list?.() ?? []) all.push(h);
    const list = tool(storeTools(store, { maxOutputBytes: 256 }), "list_blobs");
    const first = await list.call({});
    assert.equal((first.hashes as string[]).length, 3);
    assert.equal(first.next, all[2]);
    const second = await list.call({ after: first.next });
    assert.deepEqual(second.hashes, all.slice(3));
    assert.equal(second.next, undefined);
    // A backend that cannot list from a point: memory's, without `resumesList`.
    const noResume: StoreAdapter = {
      scheme: "noresume",
      async open(_uri, context) {
        const { resumesList: _, ...backend } = await memoryAdapter.open(
          new URL("memory:"),
          context,
        );
        return backend;
      },
    };
    const plainStore = await openBlobStore("noresume:", { adapters: [noResume] });
    assert.notEqual((await plainStore.describe()).operations.list.resumes, true);
    for (let i = 0; i < 5; i++) await plainStore.put(`blob ${i}`);
    const plain = await tool(storeTools(plainStore, { maxOutputBytes: 256 }), "list_blobs").call(
      {},
    );
    assert.match(String(plain.more), /only the first 3/);
  });

  it("caps share lifetimes", async () => {
    const asked: number[] = [];
    const store = {
      stat: async () => ({ size: 1 }),
      get: async () => new Uint8Array(),
      share: async (_hash: string, o: ShareOptions) => {
        asked.push(o.expiresInS);
        return { url: "https://x.example/b", expiresAt: new Date(0), expiresInS: o.expiresInS };
      },
    } as unknown as BlobStore;
    const share = tool(
      storeTools(store, { share: "approval", maxShareExpiresInS: 60 }),
      "share_blob",
    );
    assert.equal(share.approval, true);
    const hash = "a".repeat(64);
    const result = await share.call({ hash, expiresInS: 9999 });
    await share.call({ hash });
    assert.deepEqual(asked, [60, 60]);
    assert.equal(result.url, "https://x.example/b");
    assert.equal(result.expiresAt, "1970-01-01T00:00:00.000Z");
  });

  it("removes blobs", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("x");
    const remove = tool(storeTools(store, { remove: true }), "remove_blob");
    assert.deepEqual(await remove.call({ hash }), { hash, removed: true });
    assert.deepEqual(await remove.call({ hash }), { hash, removed: false });
  });
});

describe("storeTools errors", () => {
  it("reports a missing blob with the safe not_found message", async () => {
    const store = await openBlobStore("memory:");
    const read = tool(storeTools(store), "read_blob");
    assert.deepEqual(await read.call({ hash: "ab".repeat(32) }), {
      error: { kind: "not_found", message: "No blob with that hash is in the store." },
    });
  });

  const leaky = (message: string, kind: "forbidden" | "credential_failed") =>
    ({
      stat: async () => {
        throw new StoreError(kind, message);
      },
    }) as unknown as BlobStore;

  it("never carries URLs, paths or secrets", async () => {
    const a = await tool(
      storeTools(
        leaky(
          "denied for https://bucket.example/key?X-Amz-Signature=abc at /home/me/secret",
          "forbidden",
        ),
      ),
      "read_blob",
    ).call({ hash: "a".repeat(64) });
    const b = await tool(
      storeTools(leaky("token hunter2 failed", "credential_failed")),
      "check_blob",
    ).call({
      hash: "a".repeat(64),
    });
    assert.equal((a.error as { kind: string }).kind, "forbidden");
    assert.equal((b.error as { kind: string }).kind, "credential_failed");
    const text = JSON.stringify([a, b]);
    for (const secret of ["bucket.example", "X-Amz", "/home/me", "hunter2"])
      assert.ok(!text.includes(secret), secret);
  });

  it("hides other failures and bad input", async () => {
    const store = {
      stat: async () => {
        throw new Error("boom at /srv/x");
      },
    } as unknown as BlobStore;
    const read = tool(storeTools(store), "read_blob");
    assert.deepEqual(await read.call({ hash: "a" }), {
      error: { kind: "unavailable", message: "The store call failed." },
    });
    const bad = await read.call({});
    assert.equal((bad.error as { kind: string }).kind, "invalid_input");
  });

  it("rejects with the reason when aborted", async () => {
    const store = await openBlobStore("memory:");
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await assert.rejects(
      tool(storeTools(store), "check_blob").call(
        { hash: "a".repeat(64) },
        { signal: controller.signal },
      ),
      /stop/,
    );
  });
});
