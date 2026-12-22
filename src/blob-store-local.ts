import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { LocalFiles, TargetFile, TempFile } from "./blob-store-core.ts";

export const localFiles: LocalFiles = {
  async size(path) {
    return (await stat(path)).size;
  },
  async hash(path, signal) {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path, { signal }))
      digest.update(chunk as Uint8Array);
    return digest.digest("hex");
  },
  read(path) {
    return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
  },
  async create(path) {
    const temp = join(dirname(path), `.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined = await open(temp, "wx");
    const file: TargetFile = {
      async write(bytes) {
        let written = 0;
        while (written < bytes.length) {
          written += (await handle?.write(bytes, written))?.bytesWritten ?? bytes.length;
        }
      },
      async close() {
        const open = handle;
        handle = undefined;
        await open?.close();
      },
      async commit() {
        await rename(temp, path);
      },
      async discard() {
        await handle?.close().catch(() => {});
        handle = undefined;
        await rm(temp, { force: true });
      },
    };
    return file;
  },
  tempDir(requested) {
    return requested ?? tmpdir();
  },
  async createTemp(dir) {
    const path = join(dir, `.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined = await open(path, "wx");
    const file: TempFile = {
      async write(bytes) {
        let written = 0;
        while (written < bytes.length) {
          written += (await handle?.write(bytes, written))?.bytesWritten ?? bytes.length;
        }
      },
      async close() {
        const open = handle;
        handle = undefined;
        await open?.close();
      },
      read() {
        return Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
      },
      async remove() {
        await rm(path, { force: true });
      },
    };
    return file;
  },
};
