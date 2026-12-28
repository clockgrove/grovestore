import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { openBlobStore, openFiles, serveStore } from "../src/index.ts";
import {
  createFileClient,
  createFileListing,
  createTransfer,
  isStoreError,
  type StoreError,
  type TransferProgress,
} from "../src/browser.ts";

let counter = 0;

async function setup(
  options: {
    reuseStored?: boolean;
    authorize?: Parameters<typeof serveStore>[1]["authorize"];
  } = {},
  tamper = false,
) {
  const handler = serveStore(
    openFiles(await openBlobStore(`memory://browser-client-${counter++}`)),
    {
      basePath: "/files",
      reuseStored: options.reuseStored ?? true,
      authorize: options.authorize ?? (() => true),
    },
  );
  const calls: string[] = [];
  const client = createFileClient({
    baseUrl: "http://localhost/files",
    fetch: async (input, init) => {
      const request = new Request(input, init);
      calls.push(
        `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`,
      );
      const response = await handler(request);
      if (tamper && request.method === "GET" && response.ok && response.body) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        bytes[0] = (bytes[0] as number) ^ 1;
        return new Response(bytes, { status: response.status, headers: response.headers });
      }
      return response;
    },
  });
  return { client, calls };
}

const text = "hello browser client";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const file = (content = text, name = "a.txt") => new File([content], name, { type: "text/plain" });

async function failure(promise: Promise<unknown>): Promise<StoreError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(isStoreError(error), String(error));
    return error;
  }
  throw new Error("expected a rejection");
}

describe("file client", () => {
  it("uploads with progress, lists, and downloads the same bytes", async () => {
    const { client } = await setup();
    const progress: TransferProgress[] = [];
    const result = await client.upload(file(), { onProgress: (p) => progress.push(p) });
    assert.equal(result.hash, sha(text));
    assert.equal(result.skipped, false);
    assert.equal(result.entry.name, "a.txt");
    const hashes = progress.filter((p) => p.phase === "hash");
    assert.equal(hashes.at(-1)?.loaded, text.length);
    assert.equal(hashes.at(-1)?.total, text.length);
    assert.equal(progress.at(-1)?.phase, "upload");
    const listed = await client.list();
    assert.deepEqual(
      listed.entries.map((e) => e.name),
      ["a.txt"],
    );
    const seen: TransferProgress[] = [];
    const got = await client.download("a.txt", { onProgress: (p) => seen.push(p) });
    assert.equal(await got.blob.text(), text);
    assert.equal(got.hash, sha(text));
    assert.equal(seen.at(-1)?.phase, "download");
    assert.equal(await client.remove("a.txt"), 1);
  });

  it("refuses dot parts before upload, link, download or remove sends a request", async () => {
    const { client, calls } = await setup();
    for (const name of [".", "..", "./report", "draft/../report", "draft/./report", "draft/.."]) {
      for (const run of [
        () => client.upload(file(), { name, reuse: false }),
        () => client.upload(file(text, name)),
        () => client.download(name),
        () => client.remove(name),
      ]) {
        const error = await failure(run());
        assert.equal(error.kind, "invalid_input");
        assert.equal(error.message, "A name may not climb");
        assert.deepEqual(error.details, { reason: "climbs" });
        assert.deepEqual(calls, []);
      }
    }
  });

  it("refuses a name that cannot be stored before it sends a request", async () => {
    const { client, calls } = await setup();
    for (const name of ["a\ud800.txt", "a\0b"]) {
      for (const run of [
        () => client.upload(file(), { name }),
        () => client.download(name),
        () => client.remove(name),
      ]) {
        const error = await failure(run());
        assert.equal(error.kind, "invalid_input");
        assert.deepEqual(error.details, { reason: "invalid" });
        assert.deepEqual(calls, []);
      }
    }
  });

  it("preserves literal dots and percent escapes in accepted names", async () => {
    const { client } = await setup();
    const name = ".draft/.../%2e%2e/report..txt";
    const uploaded = await client.upload(file(), { name, reuse: false });
    assert.equal(uploaded.entry.name, name);
    const linked = await client.upload(file(), { name });
    assert.equal(linked.skipped, true);
    assert.equal(linked.entry.name, name);
    assert.equal(await (await client.download(name)).blob.text(), text);
    assert.equal(await client.remove(name), 2);
  });

  it("skips the upload when the server holds the bytes", async () => {
    const { client, calls } = await setup();
    await client.upload(file());
    const puts = () => calls.filter((c) => c.startsWith("PUT")).length;
    assert.equal(puts(), 1);
    const second = await client.upload(file(), { name: "dir/b c.txt" });
    assert.equal(second.skipped, true);
    assert.equal(second.entry.name, "dir/b c.txt");
    assert.equal(puts(), 1);
    assert.ok(calls.includes("POST /files/dir/b%20c.txt?stored"));
  });

  it("falls back to PUT when reuse is off on the server", async () => {
    const { client, calls } = await setup({ reuseStored: false });
    await client.upload(file());
    const second = await client.upload(file(), { name: "b.txt" });
    assert.equal(second.skipped, false);
    assert.equal(calls.filter((c) => c.startsWith("PUT")).length, 2);
  });

  it("rejects a download whose bytes changed", async () => {
    const { client } = await setup({}, true);
    await client.upload(file());
    const error = await failure(client.download("a.txt"));
    assert.equal(error.kind, "hash_mismatch");
    assert.equal(error.details.expected, sha(text));
  });

  it("keeps the server's error kinds", async () => {
    const refused = await setup({ authorize: () => false });
    const forbidden = await failure(refused.client.upload(file()));
    assert.equal(forbidden.kind, "forbidden");
    assert.equal(forbidden.details.reason, "not_allowed");
    assert.equal(forbidden.details.status, 403);

    const open = await setup();
    assert.equal(
      (await failure(open.client.download("nope.txt", { hash: sha("x") }))).kind,
      "not_found",
    );

    const typed = await setup({ authorize: () => ({ contentTypes: ["image/*"] }) });
    const wrongType = await failure(typed.client.upload(file()));
    assert.equal(wrongType.kind, "invalid_input");
    assert.equal(wrongType.details.reason, "type_not_allowed");
  });

  it("needs a name", async () => {
    const { client } = await setup();
    assert.equal((await failure(client.upload(new Blob([text])))).kind, "invalid_input");
  });

  it("aborts hashing with the signal's reason", async () => {
    const { client } = await setup();
    const reason = new Error("stop");
    const early = AbortSignal.abort(reason);
    await assert.rejects(client.upload(file(), { signal: early }), (e) => e === reason);

    const slow = createFileClient({ baseUrl: "http://localhost/files", chunkSize: 1024, fetch });
    const controller = new AbortController();
    const big = new Blob([new Uint8Array(8 * 1024 * 1024)]);
    const pending = slow.hash(big, {
      signal: controller.signal,
      onProgress: (p) => {
        if (p.loaded >= 4096) controller.abort(reason);
      },
    });
    await assert.rejects(pending, (e) => e === reason);
  });

  it("normalizes a broken or cancelled upload answer body", async () => {
    const answer = (body: ReadableStream<Uint8Array>) =>
      new Response(body, { status: 201, headers: { "content-type": "application/json" } });
    const broken = createFileClient({
      baseUrl: "http://localhost/files",
      fetch: async () =>
        answer(
          new ReadableStream({
            start: (c) => c.error(new TypeError("connection reset")),
          }),
        ),
    });
    const error = await failure(broken.upload(file(), { reuse: false }));
    assert.equal(error.kind, "unavailable");

    const reason = new Error("stop");
    const controller = new AbortController();
    const stalled = createFileClient({
      baseUrl: "http://localhost/files",
      fetch: async () => {
        setTimeout(() => controller.abort(reason), 10);
        return answer(new ReadableStream({ start() {} }));
      },
    });
    await assert.rejects(
      stalled.upload(file(), { reuse: false, signal: controller.signal }),
      (e) => e === reason,
    );
  });

  it("cancels a download while its worker is still hashing", async () => {
    const { client } = await setup();
    await client.upload(file(), { reuse: false });
    const terminated: boolean[] = [];
    class LaggingWorker {
      onmessage: ((event: { data: Record<string, unknown> }) => void) | null = null;
      onerror: ((event: { message?: string }) => void) | null = null;
      readonly #hash = createHash("sha256");
      constructor() {
        queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } }));
      }
      postMessage(msg: { type: string; bytes?: Uint8Array }) {
        if (msg.type === "chunk" && msg.bytes) this.#hash.update(msg.bytes);
        if (msg.type === "end") {
          const hash = this.#hash.digest("hex");
          setTimeout(() => this.onmessage?.({ data: { type: "done", hash } }), 100);
        }
      }
      terminate() {
        terminated.push(true);
      }
    }
    const g = globalThis as { Worker?: unknown };
    const saved = g.Worker;
    g.Worker = LaggingWorker;
    try {
      const reason = new Error("stop");
      const controller = new AbortController();
      const pending = client.download("a.txt", {
        signal: controller.signal,
        onProgress: (p) => {
          if (p.loaded === p.total) setTimeout(() => controller.abort(reason), 10);
        },
      });
      await assert.rejects(pending, (e) => e === reason);
      assert.ok(terminated.length > 0, "the hashing worker is terminated");
    } finally {
      g.Worker = saved;
    }
  });
});

describe("observable state", () => {
  it("follows a transfer and keeps the state object stable between changes", async () => {
    const { client } = await setup();
    const transfer = createTransfer(client);
    const statuses = [transfer.getState().status];
    assert.equal(transfer.getState(), transfer.getState());
    let changes = 0;
    transfer.subscribe(() => {
      changes++;
      statuses.push(transfer.getState().status);
    });
    const result = await transfer.upload(file());
    assert.equal(result?.hash, sha(text));
    assert.equal(statuses[0], "idle");
    assert.ok(statuses.indexOf("hashing") < statuses.indexOf("uploading"));
    assert.equal(statuses.at(-1), "done");
    assert.equal(transfer.getState().upload, result);
    const before = transfer.getState();
    assert.equal(transfer.getState(), before);
    assert.equal(changes, statuses.length - 1);
    const down = await transfer.download("a.txt");
    assert.equal(down?.hash, sha(text));
    transfer.reset();
    assert.equal(transfer.getState().status, "idle");
  });

  it("reports failure and cancellation without rejecting", async () => {
    const { client } = await setup({ authorize: () => false });
    const transfer = createTransfer(client);
    assert.equal(await transfer.upload(file()), undefined);
    assert.equal(transfer.getState().status, "error");
    assert.ok(isStoreError(transfer.getState().error));

    const running = transfer.upload(file());
    transfer.cancel();
    assert.equal(await running, undefined);
    assert.equal(transfer.getState().status, "cancelled");
  });

  it("lists files", async () => {
    const { client } = await setup();
    await client.upload(file());
    const listing = createFileListing(client);
    await listing.refresh();
    const state = listing.getState();
    assert.deepEqual(
      state.entries.map((e) => e.name),
      ["a.txt"],
    );
    assert.equal(state.loading, false);
    assert.equal(state.truncated, false);
  });
});
