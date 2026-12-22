import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { openBlobStore } from "../src/blob-store.ts";
import { openFiles } from "../src/core.ts";

// A collection before each sample makes the peak what the archive holds, not what is yet to be collected
// (as in test/helpers/memory.ts); Node 24 leaves the read buffers of a whole entry uncollected for a while.
setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  return Buffer.concat(parts);
}

const text = "grove store zips repeated text. ".repeat(2000);
const binary = randomBytes(5000);

describe("files zip", () => {
  it("round trips names and a hash through unzip", async () => {
    const store = await openBlobStore("memory:");
    const files = openFiles(store);
    await files.put(text, { name: "docs/a.txt", compress: true });
    await files.put("plain", { name: "docs/b.txt" });
    await files.put(binary, { name: "bin/c.dat" });
    const hash = await store.put(new TextEncoder().encode("raw bytes"));
    const archive = await collect(
      files.zip([
        "docs/a.txt",
        "docs/b.txt",
        { name: "bin/c.dat", path: "c.dat" },
        { hash, path: "raw.bin" },
      ]),
    );
    const entries = await files.unzip(archive, { prefix: "copy/" });
    assert.deepEqual(
      entries.map((entry) => entry.name),
      ["copy/docs/a.txt", "copy/docs/b.txt", "copy/c.dat", "copy/raw.bin"],
    );
    const bytesOf = async (name: string) => collect(await files.read((await files.latest(name))!));
    assert.equal((await bytesOf("copy/docs/a.txt")).toString(), text);
    assert.equal((await bytesOf("copy/docs/b.txt")).toString(), "plain");
    assert.deepEqual(await bytesOf("copy/c.dat"), binary);
    assert.equal((await bytesOf("copy/raw.bin")).toString(), "raw bytes");
  });

  it("errors the stream for a missing name and a bad path", async () => {
    const store = await openBlobStore("memory:");
    const files = openFiles(store);
    await assert.rejects(
      collect(files.zip(["nope"])),
      (e: { kind?: string; details?: { name?: string } }) =>
        e.kind === "not_found" && e.details?.name === "nope",
    );
    await files.put("x", { name: "x" });
    await assert.rejects(
      collect(files.zip([{ name: "x", path: "../x" }])),
      (e: { kind?: string; details?: { reason?: string } }) =>
        e.kind === "invalid_input" && e.details?.reason === "climbs",
    );
    await assert.rejects(
      collect(files.zip([{ hash: "zz" }])),
      (e: { kind?: string }) => e.kind === "invalid_input",
    );
  });

  it("is accepted by python's zipfile", {
    skip: spawnSync("python3", ["-V"]).status !== 0,
  }, async () => {
    const files = openFiles(await openBlobStore("memory:"));
    await files.put(text, { name: "a.txt", compress: true });
    await files.put(binary, { name: "b.bin" });
    const dir = await mkdtemp(join(tmpdir(), "zip-py-"));
    try {
      await writeFile(join(dir, "o.zip"), await collect(files.zip(["a.txt", "b.bin"])));
      const run = spawnSync("python3", ["-I", "-m", "zipfile", "-t", join(dir, "o.zip")]);
      assert.equal(run.status, 0, String(run.stderr));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("streams a large file in flat memory", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "zip-flat-"));
    try {
      const store = await openBlobStore(pathToFileURL(`${dir}/`).href);
      const files = openFiles(store);
      const chunk = randomBytes(1 << 20);
      const total = 128;
      let sent = 0;
      const entry = await files.put(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent++ >= total) controller.close();
            else controller.enqueue(chunk);
          },
        }),
        { name: "big.bin", tempDir: dir },
      );
      const baseline = () => {
        const m = process.memoryUsage();
        return m.arrayBuffers + m.external + m.heapUsed;
      };
      gc();
      const before = baseline();
      let peak = 0;
      let size = 0;
      let parts = 0;
      for await (const part of files.zip(["big.bin"])) {
        size += part.length;
        if (++parts % 32 === 0) gc();
        peak = Math.max(peak, baseline() - before);
      }
      assert.ok(size > total * (1 << 20));
      assert.ok(peak < 48 * (1 << 20), `grew ${peak} bytes`);
      assert.equal(entry.size, total * (1 << 20));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
