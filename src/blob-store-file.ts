import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream, realpathSync } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  opendir,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
// `open`, `rename` and `unlink` are called on this object so tests can replace them.
import fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import {
  checkRemoveCondition,
  drain,
  type CallOptions,
  type ListOptions,
  type WriteIdentity,
  type OperationReport,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  type StoreOperation,
} from "./blob-store.ts";
import { ImportCopy, localCopies } from "./blob-store-core.ts";
import type {
  Original,
  OriginalStore,
  RecordListOptions,
  RecordPage,
  RecordStore,
} from "./blob-store-core.ts";

const ORIGINALS_PAGE = 1000;

const HASH = /^[0-9a-f]{64}$/;
/** A record's temporary name `.<uuid>.tmp`: 1 + 36 + 4 bytes. */
const TEMP_PART_LENGTH = 41;
const TEMP_NAME =
  /^\.[0-9a-f]{64}\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

/** Age in milliseconds after which a temporary file the store made is taken for the leavings of a
 * killed write and removed by a later write. A running write touches its file every twelfth of this. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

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

const REFUSED = ["EPERM", "EACCES", "EBUSY"];
const REMOVE_RETRY_MS = [25, 50, 100];

/** Whether a refused rename or delete means another program has the file open. Only Windows
 * refuses for that reason; elsewhere a refusal is a real one. The folder itself must still accept
 * writes. */
async function inUse(error: unknown, dir: string): Promise<boolean> {
  return (
    process.platform === "win32" &&
    REFUSED.includes(codeOf(error) ?? "") &&
    (await probe(dir, constants.W_OK | constants.X_OK)) === "allowed"
  );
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

/** Makes a folder's new entries survive a power cut. Windows cannot open a folder to do it, and some
 * file systems refuse; only a failing disk is an error. */
async function syncFolder(path: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(path, "r");
    await handle.sync();
  } catch (error) {
    if (["EIO", "ENOSPC", "EDQUOT"].includes(codeOf(error) ?? "")) throw error;
  } finally {
    await handle?.close();
  }
}

/** The longest whole path the platform accepts: PATH_MAX less its NUL (4096 Linux, 1024 darwin),
 * or on Windows 32767 UTF-16 units less the `\\?\` prefix and NUL. */
function pathLimit(): number {
  if (process.platform === "darwin") return 1023;
  if (process.platform === "win32") return 32758;
  return 4095;
}

/** Bytes of `path` that count toward pathLimit(). macOS also holds a rename to the path with its
 * links followed (/var is /private/var), so there the longer of the two counts. */
function countedLength(path: string): number {
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  const written = resolve(path);
  if (process.platform !== "darwin") return bytes(written);
  // The folder may not exist yet: follow the links of its nearest parent that does.
  for (let parent = written; ; parent = dirname(parent)) {
    try {
      const real = join(realpathSync(parent), relative(parent, written));
      return Math.max(bytes(written), bytes(real));
    } catch {
      if (parent === dirname(parent)) return bytes(written);
    }
  }
}

/** Opens a folder store with a chosen stale age, so tests can use a short one. Not part of the package entry. */
export function openFileRoot(root: string, options?: { staleTempMs?: number }): StoreBackend {
  const dir = join(root, "sha256");
  const staleTempMs = options?.staleTempMs ?? STALE_TEMP_MS;
  const beat = staleTempMs / 12;
  let lastSweep: number | undefined;

  /** Removes the store's own temporary files older than the stale age. Failures are ignored. */
  async function sweep(own: string, signal?: AbortSignal): Promise<void> {
    const now = Date.now();
    if (lastSweep !== undefined && now - lastSweep < beat) return;
    lastSweep = now;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!TEMP_NAME.test(name)) continue;
      signal?.throwIfAborted();
      const path = join(dir, name);
      if (path === own) continue;
      try {
        const info = await lstat(path);
        if (info.isFile() && info.mtimeMs < now - staleTempMs) await fsp.unlink(path);
      } catch {}
    }
  }

  async function makeFolder(signal?: AbortSignal): Promise<void> {
    const first = await mkdir(dir, { recursive: true });
    if (first === undefined) return;
    const top = dirname(first);
    for (let path = dirname(dir); ; path = dirname(path)) {
      signal?.throwIfAborted();
      await syncFolder(path);
      if (path === top || path === dirname(path)) return;
    }
  }

  /** Whether the stored file holds the right bytes. If so its write time becomes now, so a sweep of
   * old blobs keeps it. False means the caller should write the file again. */
  async function renew(hash: string, signal?: AbortSignal): Promise<boolean> {
    const target = join(dir, hash);
    let handle: FileHandle | undefined;
    try {
      handle = await open(target, "r+");
      const digest = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        signal?.throwIfAborted();
        digest.update(chunk as Uint8Array);
      }
      if (digest.digest("hex") !== hash) return false;
      signal?.throwIfAborted();
      const now = new Date();
      await handle.utimes(now, now);
      await handle.sync();
      // A delete since the open leaves this handle on a file that has no name.
      const [mine, named] = [
        await handle.stat({ bigint: true }),
        await stat(target, { bigint: true }),
      ];
      return mine.dev === named.dev && mine.ino === named.ino;
    } catch {
      signal?.throwIfAborted();
      return false;
    } finally {
      await handle?.close();
    }
  }

  /** Whether the stored file holds the right bytes, read without writing to it. */
  async function intact(hash: string, signal?: AbortSignal): Promise<boolean> {
    let handle: FileHandle | undefined;
    try {
      handle = await open(join(dir, hash), "r");
      const digest = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false })) {
        signal?.throwIfAborted();
        digest.update(chunk as Uint8Array);
      }
      return digest.digest("hex") === hash;
    } catch {
      signal?.throwIfAborted();
      return false;
    } finally {
      await handle?.close();
    }
  }

  // A put must not renew a blob while an import can still roll it back. Hold the
  // claim only for renewal or publication, never while consuming an input stream.
  async function exclusive<T>(
    hash: string,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ) {
    const lock = join(dir, `.${hash}.lock`);
    const owner = join(lock, randomUUID());
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        await mkdir(lock);
        try {
          await mkdir(owner);
        } catch (error) {
          await fsp.rmdir(lock).catch(() => {});
          throw error;
        }
        break;
      } catch (error) {
        if (codeOf(error) === "ENOENT" && attempt < 100) continue;
        if (codeOf(error) !== "EEXIST" || attempt >= 100) throw error;
        // Only remove the observed owner's empty directory. A successor has a
        // different name and keeps the parent nonempty.
        if (attempt === 0) {
          try {
            if (!(await lstat(lock)).isDirectory()) throw error;
            const [name] = await readdir(lock);
            const path = name ? join(lock, name) : lock;
            if (
              (!name || /^[0-9a-f-]{36}$/.test(name)) &&
              (await lstat(path)).mtimeMs < Date.now() - staleTempMs
            ) {
              if (name) await fsp.rmdir(path);
              await fsp.rmdir(lock);
              continue;
            }
          } catch {}
        }
        await sleep(Math.min(50, attempt + 1), undefined, { signal });
      }
    }
    const timer = setInterval(() => {
      const now = new Date();
      utimes(owner, now, now).catch(() => {});
    }, beat);
    timer.unref();
    try {
      return await run();
    } finally {
      clearInterval(timer);
      await fsp.rmdir(owner).catch(() => {});
      await fsp.rmdir(lock).catch(() => {});
    }
  }

  async function publish(temp: string, hash: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // A copy can inherit read-only permissions. Windows requires write access to flush.
    const handle = await fsp.open(temp, process.platform === "win32" ? "r+" : "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const target = join(dir, hash);
    signal?.throwIfAborted();
    try {
      await fsp.rename(temp, target);
    } catch (error) {
      // Windows refuses to replace a file another process has open, such as the same blob
      // stored by another writer.
      if (!REFUSED.includes(codeOf(error) ?? "")) throw error;
      if (!(await renew(hash, signal))) {
        // A holder that shares only reads refuses the renewal too, so read the file instead.
        if (!(process.platform === "win32" && (await intact(hash, signal)))) {
          if (!(await inUse(error, dir))) throw error;
          throw new StoreError("unavailable", "Another program has the blob open", {
            details: { hash, path: dir, code: codeOf(error), inUse: true },
            cause: error,
          });
        }
      }
      await rm(temp, { force: true });
    }
  }

  /** Runs `write` with a temporary path to fill, or with none when the store already holds the blob; resolves whether it held it. */
  async function store(
    hash: string,
    write: (temp?: string) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const temp = join(dir, `.${hash}.${randomUUID()}.tmp`);
    let held = false;
    try {
      signal?.throwIfAborted();
      await makeFolder(signal);
      await sweep(temp, signal);
      if (await exclusive(hash, signal, () => renew(hash, signal))) {
        held = true;
        await write();
      } else {
        const timer = setInterval(() => {
          const now = new Date();
          utimes(temp, now, now).catch(() => {});
        }, beat);
        timer.unref();
        try {
          await write(temp);
        } finally {
          clearInterval(timer);
        }
        await exclusive(hash, signal, () => publish(temp, hash, signal));
      }
      await syncFolder(dir);
      return held;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      if (signal?.aborted) throw signal.reason;
      throw writeFailure(error, hash, dir);
    }
  }

  async function* list(options?: ListOptions) {
    const signal = options?.signal;
    const after = options?.after;
    signal?.throwIfAborted();
    const names: string[] = [];
    try {
      for await (const entry of await opendir(dir)) {
        if (HASH.test(entry.name) && (after === undefined || entry.name > after)) {
          names.push(entry.name);
        }
      }
    } catch (error) {
      const code = codeOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw mapError(error, { path: dir });
    }
    for (const name of names.sort()) {
      signal?.throwIfAborted();
      yield name;
    }
  }
  async function remove(hash: string, options?: CallOptions) {
    options?.signal?.throwIfAborted();
    const signal = options?.signal;
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.unlink(join(dir, hash));
        return true;
      } catch (error) {
        const code = codeOf(error);
        if (code === "ENOENT" || code === "ENOTDIR") return false;
        if (!(await inUse(error, dir))) throw mapError(error, { hash });
        if (attempt === REMOVE_RETRY_MS.length) {
          throw new StoreError("unavailable", "Another program has the blob open", {
            details: { hash, code, inUse: true },
            cause: error,
          });
        }
        await sleep(REMOVE_RETRY_MS[attempt] as number, undefined, { signal });
        signal?.throwIfAborted();
      }
    }
  }

  async function observeSized(
    hash: string,
    signal?: AbortSignal,
  ): Promise<{ identity: WriteIdentity; size: number } | undefined> {
    signal?.throwIfAborted();
    try {
      const info = await stat(join(dir, hash), { bigint: true });
      if (!info.isFile()) return;
      return {
        identity: {
          modifiedAt: Number(info.mtimeMs),
          generation: `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`,
        },
        size: Number(info.size),
      };
    } catch (error) {
      if (codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR") return;
      throw mapError(error, { hash });
    }
  }

  async function observe(hash: string, signal?: AbortSignal): Promise<WriteIdentity | undefined> {
    return (await observeSized(hash, signal))?.identity;
  }

  const metaDir = join(root, "metadata");
  // Room for a key under metaDir: the separator and the ab/cd fan-out pathOf inserts (6). A record
  // is first written as `.<uuid>.tmp` (TEMP_PART_LENGTH) beside its target, which openFiles counts
  // through tempPartLength when the key's last part is shorter. Encoded parts are capped at 240, so
  // NAME_MAX 255 holds.
  const maxKeyLength = Math.max(0, pathLimit() - countedLength(metaDir) - 1 - 6);
  /** Keys under hashes/ start with a 64-hex hash; on disk they fan out by its first four digits
   * (hashes/ab/cd/abcd…/), so no folder a listing reads grows with the number of hashes. */
  const pathOf = (key: string) => {
    const parts = key.split("/");
    if (parts[0] === "hashes" && (parts[1]?.length ?? 0) >= 4) {
      const hash = parts[1] as string;
      parts.splice(1, 0, hash.slice(0, 2), hash.slice(2, 4));
    }
    return join(metaDir, ...parts);
  };
  const missing = (error: unknown) => codeOf(error) === "ENOENT" || codeOf(error) === "ENOTDIR";
  const recordFailure = (error: unknown, key: string, signal?: AbortSignal) => {
    if (signal?.aborted) return signal.reason;
    if (error instanceof StoreError) return error;
    const code = codeOf(error);
    if (code === "EACCES" || code === "EPERM") return mapError(error, { key });
    return new StoreError("unavailable", "The store folder could not be used", {
      details: { key, code },
      cause: error,
    });
  };

  /** Visits keys under `base` in ascending key order, pushing those that match until `want` are held. */
  async function walk(
    base: string,
    rel: string,
    match: { prefix: string; from: string | undefined; want: number },
    out: string[],
    signal?: AbortSignal,
    fanned = "",
  ): Promise<void> {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    const ordered = entries
      .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isFile()))
      .map((entry) => ({ entry, order: entry.isDirectory() ? `${entry.name}/` : entry.name }))
      .sort((x, y) => (x.order < y.order ? -1 : x.order > y.order ? 1 : 0));
    const { prefix, from } = match;
    if (rel === "hashes/" && fanned.length < 4) {
      // A fan-out folder: every key below starts with rel + fanned + its two digits.
      for (const { entry } of ordered) {
        if (out.length >= match.want) return;
        if (!entry.isDirectory() || entry.name.length !== 2) continue;
        const lead = rel + fanned + entry.name;
        if (!lead.startsWith(prefix) && !prefix.startsWith(lead)) continue;
        if (from !== undefined && from > lead && !from.startsWith(lead)) continue;
        await walk(join(base, entry.name), rel, match, out, signal, fanned + entry.name);
      }
      return;
    }
    for (const { entry, order } of ordered) {
      if (out.length >= match.want) return;
      const key = rel + order;
      if (entry.isDirectory()) {
        if (!key.startsWith(prefix) && !prefix.startsWith(key)) continue;
        if (from !== undefined && from >= key && !from.startsWith(key)) continue;
        await walk(join(base, entry.name), key, match, out, signal);
      } else if (key.startsWith(prefix) && (from === undefined || key > from)) {
        out.push(key);
      }
    }
  }

  const records: RecordStore = {
    maxKeyLength,
    tempPartLength: TEMP_PART_LENGTH,
    async put(key, bytes, options) {
      const signal = options?.signal;
      const target = pathOf(key);
      const temp = join(dirname(target), `.${randomUUID()}.tmp`); // TEMP_PART_LENGTH
      try {
        for (let attempt = 0; ; attempt++) {
          signal?.throwIfAborted();
          await mkdir(dirname(target), { recursive: true });
          try {
            await writeFile(temp, bytes, { flag: "wx", flush: true, signal });
            signal?.throwIfAborted();
            await fsp.rename(temp, target);
            break;
          } catch (error) {
            if (codeOf(error) !== "ENOENT" || attempt > 0) throw error;
          }
        }
        signal?.throwIfAborted();
        await syncFolder(dirname(target));
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw recordFailure(error, key, signal);
      }
    },
    async get(key, options) {
      const signal = options?.signal;
      try {
        signal?.throwIfAborted();
        return new Uint8Array(await readFile(pathOf(key), { signal }));
      } catch (error) {
        if (missing(error)) return undefined;
        throw recordFailure(error, key, signal);
      }
    },
    async list(prefix, options?: RecordListOptions): Promise<RecordPage> {
      const signal = options?.signal;
      const limit = Math.min(options?.limit ?? 1000, 1000);
      const from = options?.cursor ?? options?.after;
      const slash = prefix.lastIndexOf("/");
      const head = prefix.slice(0, slash + 1);
      const size = Math.max(limit, 0);
      const found: string[] = [];
      if (size > 0) {
        try {
          await walk(
            head ? pathOf(head.slice(0, -1)) : metaDir,
            head,
            { prefix, from, want: size + 1 },
            found,
            signal,
          );
        } catch (error) {
          throw recordFailure(error, prefix, signal);
        }
      }
      const page = found.slice(0, size);
      return found.length > page.length
        ? { keys: page, cursor: page[page.length - 1] }
        : { keys: page };
    },
    async remove(key, options) {
      const signal = options?.signal;
      try {
        signal?.throwIfAborted();
        await fsp.unlink(pathOf(key));
      } catch (error) {
        if (missing(error)) return;
        throw recordFailure(error, key, signal);
      }
    },
  };

  const OWN_AREAS = new Set(["sha256", "metadata"]);
  const identityOf = (info: {
    ino: bigint;
    size: bigint;
    mtimeMs: bigint | number;
    mtimeNs: bigint;
  }): WriteIdentity => ({
    modifiedAt: Number(info.mtimeMs),
    etag: `${info.ino}-${info.size}-${info.mtimeNs}`,
  });
  const sameIdentity = (a: WriteIdentity, b: WriteIdentity) =>
    a.etag === b.etag && a.modifiedAt === b.modifiedAt;
  /** A backslash is a path separator only where the platform's is one; elsewhere it is part of a file's name. */
  const backslashSeparates = sep === "\\";
  /** A key's path under the root; a key that could leave the root or name the store's own areas is refused. */
  const originalPath = (key: string) => {
    const parts = key.split("/");
    if (
      (backslashSeparates && key.includes("\\")) ||
      parts.some((part) => part === "" || part === "." || part === "..") ||
      OWN_AREAS.has(parts[0] as string)
    )
      throw new StoreError("invalid_input", "The key is not a file beside the store's own", {
        details: { key },
      });
    return join(root, ...parts);
  };
  const originalFailure = (error: unknown, key: string, signal?: AbortSignal) => {
    if (signal?.aborted) return signal.reason;
    return mapError(error, { key });
  };

  /** Visits regular files under `base` in ascending key order, collecting keys until `want` are held. */
  async function walkOriginals(
    base: string,
    rel: string,
    match: { prefix: string; from: string | undefined; want: number },
    out: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    const ordered = entries
      .filter(
        (entry) =>
          (entry.isDirectory() || entry.isFile()) && !(rel === "" && OWN_AREAS.has(entry.name)),
      )
      .map((entry) => ({ entry, order: entry.isDirectory() ? `${entry.name}/` : entry.name }))
      .sort((x, y) => (x.order < y.order ? -1 : x.order > y.order ? 1 : 0));
    const { prefix, from } = match;
    for (const { entry, order } of ordered) {
      if (out.length >= match.want) return;
      const key = rel + order;
      if (entry.isDirectory()) {
        if (!key.startsWith(prefix) && !prefix.startsWith(key)) continue;
        if (from !== undefined && from >= key && !from.startsWith(key)) continue;
        await walkOriginals(join(base, entry.name), key, match, out, signal);
      } else if (key.startsWith(prefix) && (from === undefined || key > from)) {
        out.push(key);
      }
    }
  }

  const originals: OriginalStore = {
    async list(prefix, options) {
      const signal = options?.signal;
      if (
        prefix.startsWith("/") ||
        prefix.split(backslashSeparates ? /[/\\]/ : "/").some((part) => part === "..") ||
        (backslashSeparates && prefix.includes("\\"))
      ) {
        throw new StoreError(
          "invalid_input",
          "The prefix must be a relative key without .. or \\",
          {
            details: { prefix },
          },
        );
      }
      const slash = prefix.lastIndexOf("/");
      const head = prefix.slice(0, slash + 1);
      if (OWN_AREAS.has(head.split("/")[0] as string)) return { items: [] };
      const found: string[] = [];
      try {
        await walkOriginals(
          head ? originalPath(head.slice(0, -1)) : root,
          head,
          { prefix, from: options?.cursor, want: ORIGINALS_PAGE + 1 },
          found,
          signal,
        );
      } catch (error) {
        throw originalFailure(error, prefix, signal);
      }
      const page = found.slice(0, ORIGINALS_PAGE);
      const items: Original[] = [];
      for (const key of page) {
        signal?.throwIfAborted();
        try {
          const info = await lstat(originalPath(key), { bigint: true });
          if (!info.isFile()) continue;
          items.push({ key, size: Number(info.size), identity: identityOf(info) });
        } catch (error) {
          if (missing(error)) continue;
          throw originalFailure(error, key, signal);
        }
      }
      return found.length > page.length ? { items, cursor: page[page.length - 1] } : { items };
    },
    async read(key, options) {
      const signal = options?.signal;
      signal?.throwIfAborted();
      let handle: FileHandle | undefined;
      try {
        handle = await open(originalPath(key), "r");
        const info = await handle.stat({ bigint: true });
        if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "EISDIR" });
        if (signal?.aborted) throw signal.reason;
        const stream = handle.createReadStream();
        if (signal) {
          const onAbort = () => stream.destroy(signal.reason as Error);
          signal.addEventListener("abort", onAbort, { once: true });
          stream.once("close", () => signal.removeEventListener("abort", onAbort));
        }
        return {
          stream: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
          identity: identityOf(info),
          size: Number(info.size),
        };
      } catch (error) {
        await handle?.close().catch(() => {});
        throw originalFailure(error, key, signal);
      }
    },
    async copy(key, expected, hash, options) {
      const signal = options?.signal;
      const path = originalPath(key);
      const current = async () => {
        try {
          const info = await stat(path, { bigint: true });
          return info.isFile() ? identityOf(info) : undefined;
        } catch (error) {
          if (missing(error)) return undefined;
          throw error;
        }
      };
      const temp = join(dir, `.${hash}.${randomUUID()}.tmp`);
      try {
        signal?.throwIfAborted();
        const before = await current();
        if (!before || !sameIdentity(before, expected)) return "changed";
        await makeFolder(signal);
        await sweep(temp, signal);
        await copyFile(path, temp, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        if (process.platform === "win32") await fsp.chmod(temp, 0o600);
        signal?.throwIfAborted();
        const after = await current();
        if (!after || !sameIdentity(after, expected)) {
          await rm(temp, { force: true });
          return "changed";
        }
        await exclusive(hash, signal, async () => {
          const held = await observe(hash, signal);
          await publish(temp, hash, signal);
          try {
            signal?.throwIfAborted();
            await syncFolder(dir);
            signal?.throwIfAborted();
            if (options instanceof ImportCopy) await options.commit();
            signal?.throwIfAborted();
          } catch (error) {
            // Entry rename can succeed even if syncing its folder fails. Keep
            // the blob if we cannot first remove that entry.
            if (options instanceof ImportCopy && options.entryKey) {
              await records.remove(options.entryKey);
              // A crash must not restore the entry after its blob is gone.
              await syncFolder(dirname(pathOf(options.entryKey)));
            }
            if (!held) await remove(hash);
            throw error;
          }
        });
        return "copied";
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        if (signal?.aborted) throw signal.reason;
        throw originalFailure(error, key, signal);
      }
    },
  };

  localCopies.add(originals);
  return {
    records,
    originals,
    async describe(options) {
      options?.signal?.throwIfAborted();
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
    async get(hash, options) {
      const signal = options?.signal;
      try {
        return new Uint8Array(await readFile(join(dir, hash), { signal }));
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        throw mapError(error, { hash });
      }
    },
    async has(hash, options) {
      options?.signal?.throwIfAborted();
      try {
        return (await stat(join(dir, hash))).isFile();
      } catch (error) {
        const code = codeOf(error);
        if (code === "ENOENT" || code === "ENOTDIR") return false;
        throw mapError(error, { hash });
      }
    },
    async stat(hash, options) {
      options?.signal?.throwIfAborted();
      try {
        // bigint, as in observe, so the write time matches listEntries'.
        const info = await stat(join(dir, hash), { bigint: true });
        if (!info.isFile()) throw Object.assign(new Error("not a file"), { code: "ENOENT" });
        return { size: Number(info.size), modifiedAt: Number(info.mtimeMs) };
      } catch (error) {
        throw mapError(error, { hash });
      }
    },
    async put(hash, bytes, options) {
      const signal = options?.signal;
      return (await store(
        hash,
        async (temp) => {
          if (temp) await writeFile(temp, bytes, { flag: "wx", signal });
        },
        signal,
      ))
        ? "held"
        : undefined;
    },
    async putStream(hash, source, options) {
      const signal = options.signal;
      return (await store(
        hash,
        async (temp) => {
          // Even a held key reads the verified stream to its end, so a difference still fails hash_mismatch.
          if (!temp) return drain(source());
          const out = createWriteStream(temp, { flags: "wx" });
          try {
            await pipeline(Readable.fromWeb(source() as NodeReadableStream<Uint8Array>), out, {
              signal,
            });
          } catch (error) {
            // The lazy open may still create the file; let it finish before store() removes it.
            if (!out.closed) await new Promise<void>((done) => out.once("close", () => done()));
            throw error;
          }
        },
        signal,
      ))
        ? "held"
        : undefined;
    },
    async getStream(hash, options) {
      const signal = options?.signal;
      signal?.throwIfAborted();
      let handle: FileHandle;
      try {
        handle = await open(join(dir, hash), "r");
      } catch (error) {
        throw mapError(error, { hash });
      }
      if (signal?.aborted) {
        await handle.close();
        throw signal.reason;
      }
      const stream = handle.createReadStream();
      if (signal) {
        const onAbort = () => stream.destroy(signal.reason as Error);
        signal.addEventListener("abort", onAbort, { once: true });
        stream.once("close", () => signal.removeEventListener("abort", onAbort));
      }
      return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
    },
    async getRange(hash, { offset, length }, options) {
      const signal = options?.signal;
      signal?.throwIfAborted();
      let handle: FileHandle;
      try {
        handle = await open(join(dir, hash), "r");
      } catch (error) {
        throw mapError(error, { hash });
      }
      if (signal?.aborted) {
        await handle.close();
        throw signal.reason;
      }
      const end = length === undefined ? undefined : offset + length - 1;
      const stream = handle.createReadStream({ start: offset, end });
      if (signal) {
        const onAbort = () => stream.destroy(signal.reason as Error);
        signal.addEventListener("abort", onAbort, { once: true });
        stream.once("close", () => signal.removeEventListener("abort", onAbort));
      }
      return { stream: Readable.toWeb(stream) as ReadableStream<Uint8Array>, start: offset };
    },
    list,
    resumesList: true,
    remove,
    async *listEntries(options) {
      for await (const hash of list(options)) {
        const seen = await observeSized(hash, options?.signal);
        if (seen) yield { hash, identity: seen.identity, size: seen.size };
      }
    },
    writeIdentity: (hash, options) => observe(hash, options?.signal),
    async removeIf(hash, condition, options) {
      const current = await observe(hash, options?.signal);
      if (!current) return { status: "kept", reason: "missing" };
      const reason = checkRemoveCondition(current, condition);
      if (reason) return { status: "kept", reason };
      return (await remove(hash, options))
        ? { status: "removed" }
        : { status: "kept", reason: "missing" };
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
    return openFileRoot(root);
  },
};
