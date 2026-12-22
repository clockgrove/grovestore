import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { LocalFiles, StoredPart, TargetFile, TempFile } from "./blob-store-core.ts";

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
  async hashParts(path, partSize, signal) {
    const whole = createHash("sha256");
    const parts: Required<StoredPart>[] = [];
    let sha = createHash("sha256");
    let md5 = createHash("md5");
    let size = 0;
    const close = () => {
      parts.push({
        number: parts.length + 1,
        size,
        sha256: sha.digest("hex"),
        md5: md5.digest("hex"),
      });
      sha = createHash("sha256");
      md5 = createHash("md5");
      size = 0;
    };
    for await (const chunk of createReadStream(path, { signal })) {
      let bytes = chunk as Uint8Array;
      whole.update(bytes);
      while (bytes.length > 0) {
        const take = bytes.subarray(0, partSize - size);
        sha.update(take);
        md5.update(take);
        size += take.length;
        bytes = bytes.subarray(take.length);
        if (size === partSize) close();
      }
    }
    if (size > 0 || parts.length === 0) close();
    return { sha256: whole.digest("hex"), parts };
  },
  async readRange(path, offset, length, signal) {
    signal?.throwIfAborted();
    const handle = await open(path, "r");
    try {
      const bytes = new Uint8Array(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(bytes, read, length - read, offset + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return bytes.subarray(0, read);
    } finally {
      await handle.close();
    }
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
