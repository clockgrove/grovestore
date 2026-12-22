import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  type BlobStore,
  type CheckedContent,
  detectType,
  isRuleError,
  isStoreError,
  openBlobStore,
  openFiles,
  RuleError,
  type ShareOptions,
  type StoreBackend,
  type StoreCallEnd,
  type StoreCallEvent,
  type UploadLinkOptions,
  withRules,
} from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const png = Uint8Array.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...new Array(24).fill(1),
]);
const words = new TextEncoder().encode("plain words, no magic");

function refused(rule: string) {
  return (e: unknown) => {
    assert.ok(isRuleError(e), String(e));
    assert.ok(e instanceof RuleError);
    assert.ok(isStoreError(e));
    assert.equal(e.kind, "invalid_input");
    assert.equal(e.name, "RuleError");
    assert.equal(e.rule, rule);
    assert.equal(e.details.rule, rule);
    return true;
  };
}

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

async function stores(): Promise<Array<[string, BlobStore]>> {
  const dir = await tempDir("rules-");
  dirs.push(dir);
  return [
    ["memory", await openBlobStore("memory:")],
    ["file", await openBlobStore(pathToFileURL(dir).href)],
  ];
}

describe("size", () => {
  it("refuses every kind of source, a file and a stream of known size", async () => {
    for (const [label, inner] of await stores()) {
      const store = withRules(inner, { maxSize: 10 });
      const big = new Uint8Array(11).fill(7);
      const hash = sha256Hex(big);
      const sources = {
        bytes: big,
        text: "x".repeat(11),
        blob: new Blob([big]),
        stream: streamOf(big),
      };
      for (const [kind, source] of Object.entries(sources)) {
        await assert.rejects(store.put(source), refused("size"), `${label} ${kind}`);
      }
      assert.equal(await inner.has(hash), false, label);
      assert.equal(await inner.has(sha256Hex(new TextEncoder().encode("x".repeat(11)))), false);

      const dir = await tempDir("rules-src-");
      dirs.push(dir);
      const path = join(dir, "big.bin");
      await writeFile(path, big);
      await assert.rejects(store.putFile(path), refused("size"), `${label} putFile`);
      await assert.rejects(
        store.putStream(hash, streamOf(big), { size: 11 }),
        refused("size"),
        `${label} putStream`,
      );
      assert.equal(await inner.has(hash), false, label);

      const small = new Uint8Array(10).fill(7);
      assert.equal(await store.put(small), sha256Hex(small));
      assert.equal(
        await store.putStream(sha256Hex(small), streamOf(small), { size: 10 }),
        sha256Hex(small),
      );
    }
  });
});

describe("type", () => {
  it("refuses a type that is not allowed and accepts wildcards", async () => {
    const inner = await openBlobStore("memory:");
    const store = withRules(inner, { types: ["image/*", "text/plain"] });
    await assert.rejects(store.put(words, { contentType: "application/pdf" }), refused("type"));
    assert.equal(await inner.has(sha256Hex(words)), false);
    assert.equal(
      await store.put(words, { contentType: "TEXT/Plain; charset=utf-8" }),
      sha256Hex(words),
    );
    assert.equal(await store.put(png), sha256Hex(png));
    const exact = withRules(await openBlobStore("memory:"), { types: ["image/jpeg"] });
    await assert.rejects(exact.put(png), refused("type"));
  });

  it("refuses content of unknown type when types are set and no type is claimed", async () => {
    const inner = await openBlobStore("memory:");
    const store = withRules(inner, { types: ["image/*"] });
    await assert.rejects(store.put(words), refused("type"));
    assert.equal(await inner.has(sha256Hex(words)), false);
    assert.equal(await store.put(words, { contentType: "image/png" }), sha256Hex(words));
  });

  it("refuses a mismatch with matchType and trusts the bytes otherwise", async () => {
    const inner = await openBlobStore("memory:");
    const strict = withRules(inner, { matchType: true });
    await assert.rejects(strict.put(png, { contentType: "image/jpeg" }), refused("type"));
    assert.equal(await inner.has(sha256Hex(png)), false);
    assert.equal(await strict.put(png, { contentType: "image/png" }), sha256Hex(png));
    const lenient = withRules(await openBlobStore("memory:"), { types: ["image/*"] });
    assert.equal(await lenient.put(png, { contentType: "text/plain" }), sha256Hex(png));
    const typed = withRules(await openBlobStore("memory:"), { types: ["text/plain"] });
    await assert.rejects(typed.put(png, { contentType: "text/plain" }), refused("type"));
  });

  it("applies to putFile and to putStream", async () => {
    for (const [label, inner] of await stores()) {
      const store = withRules(inner, { types: ["image/*"] });
      const dir = await tempDir("rules-src-");
      dirs.push(dir);
      const path = join(dir, "a.bin");
      await writeFile(path, words);
      await assert.rejects(store.putFile(path), refused("type"), label);
      await assert.rejects(
        store.putStream(sha256Hex(words), streamOf(words), { size: words.length }),
        refused("type"),
        label,
      );
      assert.equal(await inner.has(sha256Hex(words)), false, label);
      await writeFile(path, png);
      assert.equal(await store.putFile(path), sha256Hex(png), label);
      assert.equal(
        await store.putStream(sha256Hex(png), streamOf(png), { size: png.length }),
        sha256Hex(png),
      );
    }
  });

  it("putStream still reports a stream that differs from its hash", async () => {
    const store = withRules(await openBlobStore("memory:"), { types: ["image/*"] });
    await assert.rejects(
      store.putStream(sha256Hex(words), streamOf(png), { size: png.length }),
      (e: unknown) => isStoreError(e) && e.kind === "hash_mismatch",
    );
  });

  it("detectType is exported", () => {
    assert.equal(detectType(png), "image/png");
  });
});

describe("name", () => {
  it("refuses a name before any byte is read", async () => {
    const inner = await openBlobStore("memory:");
    let opened = false;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          opened = true;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const store = withRules(inner, { names: /^[a-z]+\.png$/ });
    await assert.rejects(store.put(source, { name: "../x.png" }), refused("name"));
    assert.equal(opened, false);
    await assert.rejects(store.put(png, { name: "A.png" }), refused("name"));
    assert.equal(await store.put(png, { name: "a.png" }), sha256Hex(png));
    assert.equal(await store.put(words), sha256Hex(words));
    const byFunction = withRules(inner, { names: (name) => name.endsWith(".txt") });
    await assert.rejects(byFunction.put(png, { name: "a.png" }), refused("name"));
  });

  it("keeps a global pattern stable", async () => {
    const store = withRules(await openBlobStore("memory:"), { names: /a/g });
    await store.put(png, { name: "a" });
    await store.put(png, { name: "a" });
  });
});

describe("checks", () => {
  it("sees the file, runs in order after the other rules, and can refuse", async () => {
    const seen: Array<CheckedContent & { body: Uint8Array; signal: boolean }> = [];
    const order: string[] = [];
    const inner = await openBlobStore("memory:");
    const store = withRules(inner, {
      maxSize: 100,
      checks: [
        async (file, options) => {
          order.push("first");
          const body = new Uint8Array(await new Response(file.stream()).arrayBuffer());
          seen.push({ ...file, body, signal: options.signal !== undefined });
        },
        (file) => {
          order.push("second");
          return file.name !== "bad.png";
        },
      ],
    });
    const controller = new AbortController();
    await store.put(png, { contentType: "image/png", name: "ok.png", signal: controller.signal });
    assert.equal(seen.length, 1);
    const [file] = seen;
    assert.equal(file?.hash, sha256Hex(png));
    assert.equal(file?.size, png.length);
    assert.equal(file?.type, "image/png");
    assert.equal(file?.claimedType, "image/png");
    assert.equal(file?.name, "ok.png");
    assert.deepEqual(file?.head, png);
    assert.deepEqual(file?.body, png);
    assert.equal(file?.signal, true);

    order.length = 0;
    await assert.rejects(store.put(words, { name: "bad.png" }), refused("check"));
    assert.deepEqual(order, ["first", "second"]);
    assert.equal(await inner.has(sha256Hex(words)), false);

    order.length = 0;
    await assert.rejects(store.put(new Uint8Array(101)), refused("size"));
    assert.deepEqual(order, []);
  });

  it("passes a thrown error through unchanged", async () => {
    const failure = new Error("scanner down");
    const inner = await openBlobStore("memory:");
    const store = withRules(inner, {
      checks: [
        () => {
          throw failure;
        },
      ],
    });
    await assert.rejects(store.put(words), (e) => e === failure);
    assert.equal(await inner.has(sha256Hex(words)), false);
  });

  it("runs on putStream and putFile", async () => {
    for (const [label, inner] of await stores()) {
      let runs = 0;
      const store = withRules(inner, {
        checks: [
          () => {
            runs++;
            return false;
          },
        ],
      });
      await assert.rejects(
        store.putStream(sha256Hex(words), streamOf(words), { size: words.length }),
        refused("check"),
        label,
      );
      const dir = await tempDir("rules-src-");
      dirs.push(dir);
      const path = join(dir, "a.bin");
      await writeFile(path, words);
      await assert.rejects(store.putFile(path), refused("check"), label);
      assert.equal(runs, 2);
      assert.equal(await inner.has(sha256Hex(words)), false, label);
    }
  });
});

describe("openFiles", () => {
  it("refuses with no entry and records the detected type", async () => {
    const inner = await openBlobStore("memory:");
    const store = withRules(inner, {
      types: ["image/*"],
      names: /^[a-z]+\.png$/,
      maxSize: 100,
      checks: [(file) => file.name !== "virus.png"],
    });
    const files = openFiles(store);
    await assert.rejects(files.put(png, { name: "Bad.png" }), refused("name"));
    await assert.rejects(files.put(words, { name: "words.png" }), refused("type"));
    await assert.rejects(files.put(png, { name: "virus.png" }), refused("check"));
    await assert.rejects(
      files.put(new Uint8Array(101), { name: "big.png", contentType: "image/png" }),
      refused("size"),
    );
    for (const name of ["Bad.png", "words.png", "virus.png", "big.png"])
      assert.equal(await files.latest(name), undefined, name);
    const found = [];
    for await (const entry of files.find({ prefix: "" })) found.push(entry);
    assert.deepEqual(found, []);
    assert.equal(await inner.has(sha256Hex(png)), false);

    const entry = await files.put(png, { name: "good.png" });
    assert.equal(entry.contentType, "image/png");
    assert.equal(entry.hash, sha256Hex(png));
    const claimed = await files.put(png, { name: "other.png", contentType: "image/png" });
    assert.equal(claimed.contentType, "image/png");
  });

  it("judges the name, the claim and the original bytes of a compressed file", async () => {
    const inner = await openBlobStore("memory:");
    const seen: Array<{ name?: string; claimedType?: string; body: string }> = [];
    const store = withRules(inner, {
      types: ["text/plain"],
      names: /^[a-z]+\.txt$/,
      checks: [
        async (file) => {
          seen.push({
            ...(file.name === undefined ? {} : { name: file.name }),
            ...(file.claimedType === undefined ? {} : { claimedType: file.claimedType }),
            body: await new Response(file.stream()).text(),
          });
          return file.name !== "virus.txt";
        },
      ],
    });
    const files = openFiles(store);
    const note = "a note that repeats, a note that repeats, a note that repeats, a note";
    await assert.rejects(files.put(note, { name: "Bad.EXE", compress: true }), refused("name"));
    await assert.rejects(
      files.put(note, { name: "a.txt", contentType: "image/png", compress: true }),
      refused("type"),
    );
    await assert.rejects(
      files.put(note, { name: "virus.txt", contentType: "text/plain", compress: true }),
      refused("check"),
    );
    for (const name of ["Bad.EXE", "a.txt", "virus.txt"])
      assert.equal(await files.latest(name), undefined, name);
    const listed: string[] = [];
    for await (const hash of inner.list?.() ?? []) listed.push(hash);
    assert.deepEqual(listed, []);

    const entry = await files.put(note, {
      name: "a.txt",
      contentType: "text/plain",
      compress: true,
    });
    assert.equal(entry.encoding, "gzip");
    assert.equal(entry.contentType, "text/plain");
    assert.equal(await new Response(await files.read(entry)).text(), note);
    assert.deepEqual(seen.at(-1), { name: "a.txt", claimedType: "text/plain", body: note });
    assert.deepEqual(
      seen.map((file) => file.name),
      ["virus.txt", "a.txt"],
    );
  });

  it("leaves a store without rules alone", async () => {
    const files = openFiles(await openBlobStore("memory:"));
    const entry = await files.put(png, { name: "a.png" });
    assert.equal(entry.contentType, undefined);
  });
});

function linkStore() {
  const shares: Array<Record<string, unknown>> = [];
  const uploads: Array<Record<string, unknown>> = [];
  const backend = {
    async describe() {
      return { identity: "tester", auth: "none" };
    },
    async get() {
      return new Uint8Array();
    },
    async has() {
      return true;
    },
    async share(_hash: string, options: ShareOptions) {
      shares.push({ ...options });
      return {
        url: "https://example.test/x",
        expiresAt: new Date(0),
        expiresInS: options.expiresInS,
      };
    },
    async uploadLink(_hash: string, options: UploadLinkOptions) {
      uploads.push({ ...options });
      return {
        url: "https://example.test/up",
        method: "PUT",
        headers: {},
        expiresAt: new Date(0),
        expiresInS: options.expiresInS,
      };
    },
    shareResponseHeaders: true,
  } as unknown as StoreBackend;
  const open = openBlobStore("mem://x", { adapters: [{ scheme: "mem", open: () => backend }] });
  return { shares, uploads, open };
}

describe("links", () => {
  const hash = sha256Hex(png);

  it("limits the life of share and upload links", async () => {
    const { shares, uploads, open } = linkStore();
    const store = withRules(await open, { maxLinkLifeS: 60, maxSize: 100 });
    assert.ok(store.share && store.uploadLink);
    await assert.rejects(store.share(hash, { expiresInS: 61 }), refused("link"));
    await assert.rejects(
      store.blob(hash).share?.({ expiresInS: 61 }) as Promise<unknown>,
      refused("link"),
    );
    await assert.rejects(store.uploadLink(hash, { size: 5, expiresInS: 61 }), refused("link"));
    await assert.rejects(store.uploadLink(hash, { size: 101, expiresInS: 10 }), refused("size"));
    assert.deepEqual([shares.length, uploads.length], [0, 0]);
    assert.equal((await store.share(hash, { expiresInS: 60 })).expiresInS, 60);
    assert.equal((await store.blob(hash).share?.({ expiresInS: 30 }))?.expiresInS, 30);
    await store.uploadLink(hash, { size: 100, expiresInS: 60 });
    assert.deepEqual([shares.length, uploads.length], [2, 1]);
  });

  it("forces a download", async () => {
    const { shares, open } = linkStore();
    const store = withRules(await open, { forceDownload: true });
    await store.share?.(hash, { expiresInS: 10, disposition: "inline", fileName: "a.png" });
    await store.blob(hash).share?.({ expiresInS: 10 });
    assert.equal(shares.length, 2);
    for (const call of shares) assert.match(String(call.contentDisposition), /^attachment/);
    const plain = withRules(await open, {});
    await plain.share?.(hash, { expiresInS: 10, disposition: "inline" });
    assert.match(String(shares[2]?.contentDisposition), /^inline/);
  });

  it("has no share or uploadLink where the store has none", async () => {
    const store = withRules(await openBlobStore("memory:"), { maxLinkLifeS: 5 });
    assert.equal(store.share, undefined);
    assert.equal(store.uploadLink, undefined);
    assert.equal(store.blob(hash).share, undefined);
  });
});

describe("composition", () => {
  it("validates rules up front", async () => {
    const inner = await openBlobStore("memory:");
    for (const rules of [
      { maxSize: -1 },
      { maxSize: 1.5 },
      { types: ["image"] },
      { maxLinkLifeS: 0 },
      { names: "x" },
      { checks: [1] },
    ]) {
      assert.throws(
        () => withRules(inner, rules as never),
        (e: unknown) => isStoreError(e) && e.kind === "invalid_input",
        JSON.stringify(rules),
      );
    }
  });

  it("reads through the wrapper and its readonly view has no put", async () => {
    const inner = await openBlobStore("memory:");
    const store = withRules(inner, { maxSize: 100 });
    assert.equal(store.uri, inner.uri);
    assert.ok(Object.isFrozen(store));
    const hash = await store.put(words);
    assert.deepEqual(await store.get(hash), words);
    assert.equal(await store.has(hash), true);
    assert.equal((await store.stat(hash)).size, words.length);
    assert.equal(await store.blob(hash).text(), "plain words, no magic");
    const listed = [];
    for await (const h of store.list?.() ?? []) listed.push(h);
    assert.deepEqual(listed, [hash]);
    const view = store.readonly();
    assert.deepEqual(await view.get(hash), words);
    assert.equal("put" in view, false);
    assert.equal(await store.remove?.(hash), true);
    assert.equal(await store.has(hash), false);
  });

  it("shows a refusal to an observer as a failed put and an allowed put once", async () => {
    const events: StoreCallEvent[] = [];
    const inner = await openBlobStore("memory:", { observer: (event) => void events.push(event) });
    const store = withRules(inner, { maxSize: 10 });
    await assert.rejects(store.put(new Uint8Array(11)), refused("size"));
    const ends = events.filter((e) => e.phase === "end" && e.operation === "put");
    assert.equal(ends.length, 1);
    assert.equal((ends[0] as StoreCallEnd).outcome, "failed");
    assert.equal((ends[0] as StoreCallEnd).errorKind, "invalid_input");
    events.length = 0;
    await store.put(new Uint8Array(3));
    const ok = events.filter((e) => e.phase === "end" && e.operation === "put");
    assert.equal(ok.length, 1);
    assert.equal((ok[0] as StoreCallEnd).outcome, "ok");
  });

  it("stacks: both sets of rules apply", async () => {
    const inner = await openBlobStore("memory:");
    const store = withRules(withRules(inner, { maxSize: 50 }), { types: ["image/*"] });
    await assert.rejects(store.put(new Uint8Array(51).fill(1)), refused("size"));
    await assert.rejects(store.put(new Uint8Array(5).fill(1)), refused("type"));
    await assert.rejects(
      store.put(Uint8Array.from([...png, ...new Array(40).fill(2)])),
      refused("size"),
    );
    assert.equal(await store.put(png), sha256Hex(png));
  });

  it("stacks: the inner rules see the claimed name and type", async () => {
    const inner = await openBlobStore("memory:");
    const store = withRules(withRules(inner, { names: /\.png$/, matchType: true }), {
      maxSize: 100,
    });
    await assert.rejects(store.put(png, { name: "x.exe" }), refused("name"));
    await assert.rejects(store.put(png, { contentType: "application/pdf" }), refused("type"));
    assert.equal(await inner.has(sha256Hex(png)), false);
    assert.equal(await store.put(png, { name: "x.png", contentType: "image/png" }), sha256Hex(png));
  });

  it("keeps a claimed text type for text that starts like a short signature", async () => {
    const store = withRules(await openBlobStore("memory:"), { types: ["application/json"] });
    const bytes = new TextEncoder().encode("true");
    assert.equal(await store.put(bytes, { contentType: "application/json" }), sha256Hex(bytes));
  });
});
