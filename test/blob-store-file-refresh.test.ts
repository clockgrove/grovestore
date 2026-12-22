import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { fileAdapter } from "../src/blob-store-file.ts";
import {
  bytesStream,
  type PutOptions,
  type PutStreamOptions,
  StoreError,
  StoreRegistry,
} from "../src/blob-store.ts";
import { sha256Hex as sha } from "../src/sha256.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const enc = (text: string) => new TextEncoder().encode(text);
const stream = bytesStream;

describe("put refresh", () => {
  it("makes the write time of a held blob current", async () => {
    const dir = await tempDir("blob-refresh-");
    dirs.push(dir);
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter(fileAdapter)
      .open(pathToFileURL(dir).href);
    const bytes = enc("refreshed");
    const hash = await store.put(bytes);
    const old = new Date(Date.now() - 7 * 86_400_000);
    await utimes(join(dir, "sha256", hash), old, old);
    const cutoff = Date.now() - 86_400_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store.put(bytes, { refresh: true });
    assert.deepEqual(await store.removeIf?.(hash, { notWrittenAfter: cutoff }), {
      status: "kept",
      reason: "newer",
    });
    assert.equal(await store.has(hash), true);
  });

  it("ignores a refresh that is not true, as before refresh existed", async () => {
    const dir = await tempDir("blob-refresh-");
    dirs.push(dir);
    const seen: (PutOptions | PutStreamOptions)[] = [];
    const store = await new StoreRegistry({ builtIns: false })
      .registerAdapter({
        scheme: "seen",
        open: () => ({
          describe: async () => ({ identity: "seen", auth: "none" }),
          get: async () => {
            throw new StoreError("not_found", "absent");
          },
          has: async () => false,
          put: async (_hash, _bytes, options) => {
            seen.push(options ?? {});
          },
          putStream: async (_hash, source, options) => {
            for await (const _ of source());
            seen.push(options);
          },
        }),
      })
      .open("seen://x");
    const bytes = enc("ignored");
    const refresh = "yes" as never;
    const file = join(dir, "source");
    await writeFile(file, bytes);
    assert.equal(await store.put(bytes, { refresh }), sha(bytes));
    await store.putStream(sha(bytes), stream(bytes), { size: bytes.length, refresh });
    await store.putFile(file, { refresh });
    await store.putStreamUnhashed(stream(bytes), { refresh, tempDir: dir });
    assert.ok(seen.length >= 4);
    for (const options of seen) assert.equal("refresh" in options, false);
  });

  it("passes refresh to the backend only when it is true", async () => {
    const puts: (PutOptions | undefined)[] = [];
    const streams: PutStreamOptions[] = [];
    const registry = new StoreRegistry({ builtIns: false }).registerAdapter({
      scheme: "rec",
      open: () => ({
        async describe() {
          return { identity: "tester", auth: "none" };
        },
        async get() {
          throw new StoreError("not_found", "absent");
        },
        async has() {
          return false;
        },
        async put(_hash, _bytes, options) {
          puts.push(options);
        },
      }),
    });
    const streaming = new StoreRegistry({ builtIns: false }).registerAdapter({
      scheme: "rec",
      open: () => ({
        async describe() {
          return { identity: "tester", auth: "none" };
        },
        async get() {
          throw new StoreError("not_found", "absent");
        },
        async has() {
          return false;
        },
        async putStream(_hash, source, options) {
          await new Response(source()).arrayBuffer();
          streams.push(options);
        },
      }),
    });
    const bytes = enc("recorded");
    const store = await registry.open("rec://x");
    await store.put(bytes);
    await store.put(bytes, { refresh: false });
    await store.put(bytes, { refresh: true });
    assert.equal(puts.length, 3);
    assert.equal("refresh" in (puts[0] ?? {}), false);
    assert.equal("refresh" in (puts[1] ?? {}), false);
    assert.equal(puts[2]?.refresh, true);

    const other = await streaming.open("rec://x");
    const size = bytes.length;
    await other.putStream(sha(bytes), stream(bytes), { size });
    await other.putStream(sha(bytes), stream(bytes), { size, refresh: true });
    await other.put(bytes, { refresh: true });
    assert.equal("refresh" in (streams[0] ?? {}), false);
    assert.equal(streams[1]?.refresh, true);
    assert.equal(streams[2]?.refresh, true);
  });
});
