import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  access,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import {
  checkRemoveCondition,
  type WriteIdentity,
  type OperationReport,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  type StoreOperation,
} from "./blob-store.ts";

const HASH = /^[0-9a-f]{64}$/;

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function mapError(error: unknown, details: Record<string, unknown>): StoreError {
  if (error instanceof StoreError) return error;
  const code = codeOf(error);
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new StoreError("not_found", "The blob is not in the store", { details, cause: error });
  }
  if (code === "EACCES" || code === "EPERM") {
    return new StoreError("forbidden", "The store folder refuses access", {
      details,
      cause: error,
    });
  }
  return new StoreError("unavailable", "The store folder could not be used", {
    details: { ...details, code },
    cause: error,
  });
}

// A missing blob is no failure of a write: the folder itself cannot hold one.
function writeFailure(error: unknown, hash: string, path: string): StoreError {
  const code = codeOf(error);
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new StoreError("unavailable", "The store folder could not be used", {
      details: { hash, path, code },
      cause: error,
    });
  }
  return mapError(error, { hash, path });
}

function identity(): string {
  try {
    return userInfo().username;
  } catch {
    const uid = process.getuid?.();
    return uid === undefined ? "unknown" : `uid:${uid}`;
  }
}

/** Whether the folder at `path`, or the nearest existing folder above it that would hold it, grants
 * `mode`. Anything other than a folder there (a regular file, say) is denied. */
async function probe(path: string, mode: number): Promise<"allowed" | "denied"> {
  let dir = path;
  for (;;) {
    try {
      if (!(await stat(dir)).isDirectory()) return "denied";
      break;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return "denied";
      dir = parent;
    }
  }
  try {
    await access(dir, mode);
    return "allowed";
  } catch {
    return "denied";
  }
}

function openRoot(root: string): StoreBackend {
  const dir = join(root, "sha256");
  async function* list() {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw mapError(error, { path: dir });
    }
    for (const name of names.filter((n) => HASH.test(n)).sort()) yield name;
  }
  async function remove(hash: string) {
    try {
      await unlink(join(dir, hash));
      return true;
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw mapError(error, { hash });
    }
  }

  async function observe(hash: string): Promise<WriteIdentity | undefined> {
    try {
      const info = await stat(join(dir, hash), { bigint: true });
      if (!info.isFile()) return;
      return {
        modifiedAt: Number(info.mtimeMs),
        generation: `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`,
      };
    } catch (error) {
      if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return;
      throw mapError(error, { hash });
    }
  }

  return {
    async describe() {
      const read = await probe(dir, constants.R_OK | constants.X_OK);
      const write = await probe(dir, constants.W_OK | constants.X_OK);
      const report = (state: "allowed" | "denied"): OperationReport => ({
        state,
        learnedBy: "probe",
      });
      const operations: Partial<Record<StoreOperation, OperationReport>> = {
        get: report(read),
        has: report(read),
        list: report(read),
        put: report(write),
        remove: report(write),
      };
      return { identity: identity(), auth: "local", operations };
    },
    async get(hash) {
      try {
        return new Uint8Array(await readFile(join(dir, hash)));
      } catch (error) {
        throw mapError(error, { hash });
      }
    },
    async has(hash) {
      try {
        return (await stat(join(dir, hash))).isFile();
      } catch (error) {
        const code = codeOf(error);
        if (code === "ENOENT" || code === "ENOTDIR") return false;
        throw mapError(error, { hash });
      }
    },
    async put(hash, bytes) {
      const target = join(dir, hash);
      const temp = join(dir, `.${hash}.${randomUUID()}.tmp`);
      try {
        await mkdir(dir, { recursive: true });
        try {
          if ((await stat(target)).isFile()) return;
        } catch (error) {
          if (codeOf(error) !== "ENOENT") throw error;
        }
        await writeFile(temp, bytes, { flag: "wx" });
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw writeFailure(error, hash, dir);
      }
    },
    async putStream(hash, source) {
      const target = join(dir, hash);
      const temp = join(dir, `.${hash}.${randomUUID()}.tmp`);
      try {
        await mkdir(dir, { recursive: true });
        let exists = false;
        try {
          exists = (await stat(target)).isFile();
        } catch (error) {
          if (codeOf(error) !== "ENOENT") throw error;
        }
        if (exists) {
          // The key is held: read the verified stream to its end so a difference still fails
          // hash_mismatch, and leave the object untouched.
          const reader = source().getReader();
          while (!(await reader.read()).done) {}
          return;
        }
        await pipeline(
          Readable.fromWeb(source() as NodeReadableStream<Uint8Array>),
          createWriteStream(temp, { flags: "wx" }),
        );
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw writeFailure(error, hash, dir);
      }
    },
    async getStream(hash) {
      let handle: FileHandle;
      try {
        handle = await open(join(dir, hash), "r");
      } catch (error) {
        throw mapError(error, { hash });
      }
      return Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
    },
    list,
    remove,
    async *listEntries() {
      for await (const hash of list()) {
        const identity = await observe(hash);
        if (identity) yield { hash, identity };
      }
    },
    async removeIf(hash, condition) {
      const current = await observe(hash);
      if (!current) return { status: "kept", reason: "missing" };
      const reason = checkRemoveCondition(current, condition);
      if (reason) return { status: "kept", reason };
      return (await remove(hash)) ? { status: "removed" } : { status: "kept", reason: "missing" };
    },
  };
}

/** A folder store: `<root>/sha256/<hex>` holds each blob's raw bytes. */
export const fileAdapter: StoreAdapter = {
  scheme: "file",
  open(uri) {
    let root: string;
    try {
      root = fileURLToPath(uri);
    } catch (error) {
      throw new StoreError("invalid_input", "This file URI names no local folder", {
        details: { uri: uri.href },
        cause: error,
      });
    }
    return openRoot(root);
  },
};
