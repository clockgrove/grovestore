import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { azAdapter } from "./blob-store-az.ts";
import type * as core from "./blob-store-core.ts";
import {
  type CallOptions,
  isStoreError,
  type OpenBlobStoreOptions,
  sendReopenable,
  StoreRegistry as CoreStoreRegistry,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  usePlatform,
} from "./blob-store-core.ts";
import { fileAdapter } from "./blob-store-file.ts";
import { gsAdapter } from "./blob-store-gs.ts";
import { httpsAdapter } from "./blob-store-https.ts";
import { localFiles } from "./blob-store-local.ts";
import { s3Adapter } from "./blob-store-s3.ts";

export * from "./blob-store-core.ts";

usePlatform({
  adapters: () => [azAdapter, fileAdapter, gsAdapter, httpsAdapter, s3Adapter],
  files: localFiles,
});

/** Options of putStreamUnhashed. */
export interface PutUnhashedOptions extends CallOptions {
  /** The most bytes the stream may carry; a longer stream fails invalid_input as soon as it passes the cap and nothing is stored. */
  maxSize?: number;
  /** The folder the bytes wait in until their hash is known; default os.tmpdir(). */
  tempDir?: string;
  /** As put's refresh: when the store already holds the blob, make its write time current. */
  refresh?: boolean;
}

/** What putStreamUnhashed stored. */
export interface StoredBlob {
  hash: string;
  size: number;
}

/** What callers use. */
export interface BlobStore extends core.BlobStore {
  /** Stores a stream whose hash and size are not known yet: the bytes wait in a temporary file in `tempDir` while they are hashed, then are sent as putFile sends; resolves the hash and size. Memory stays flat. A stream that breaks, passes `maxSize` or is aborted leaves nothing under a key, and the temporary file is removed in every outcome. */
  putStreamUnhashed(
    stream: ReadableStream<Uint8Array>,
    options?: PutUnhashedOptions,
  ): Promise<StoredBlob>;
}

const noop = () => {};

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}

/** Rejects with the signal's reason as soon as it aborts, and swallows what `run` settles with later. */
function raceAbort<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  if (!signal) return run();
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    run().then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) reject(signal.reason);
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? signal.reason : error);
      },
    );
  });
}

/** A stream the caller gave broke: retrying the store cannot help. */
function sourceFailure(error: unknown, details: Record<string, unknown>): StoreError {
  if (isStoreError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new StoreError("invalid_input", `The source could not be read: ${message}`, {
    details,
    cause: error,
  });
}

const PATH_CODES = [
  "EACCES",
  "EISDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "ENOENT",
  "ENOTDIR",
  "ENOTEMPTY",
  "EPERM",
  "EROFS",
];

function tempFailure(error: unknown, tempDir: string): StoreError {
  if (isStoreError(error)) return error;
  const code = (error as NodeJS.ErrnoException).code;
  return new StoreError(
    PATH_CODES.includes(code ?? "") ? "invalid_input" : "unavailable",
    "The temporary file cannot be written",
    { details: { operation: "putStreamUnhashed", tempDir, code }, cause: error },
  );
}

/** Adds putStreamUnhashed, which needs a file system, to a store the core registry opened. */
function extendStore(base: core.BlobStore, backend: StoreBackend | undefined): BlobStore {
  const store = base as BlobStore;

  function requireWrite(): void {
    if (backend && backend.put === undefined && backend.putStream === undefined) {
      const scheme = new URL(store.uri).protocol.slice(0, -1);
      throw new StoreError("unsupported", `The ${scheme} store does not accept writes`, {
        details: { operation: "put" },
      });
    }
  }

  store.putStreamUnhashed = async (stream, options) => {
    const signal = options?.signal;
    throwIfAborted(signal);
    const operation = "putStreamUnhashed";
    if (!(stream instanceof ReadableStream)) {
      throw new StoreError("invalid_input", "putStreamUnhashed takes a ReadableStream", {
        details: { operation },
      });
    }
    if (stream.locked) {
      throw new StoreError("invalid_input", "putStreamUnhashed takes a stream that is not locked", {
        details: { operation },
      });
    }
    const maxSize = options?.maxSize;
    if (maxSize !== undefined && !(Number.isSafeInteger(maxSize) && maxSize >= 0)) {
      throw new StoreError(
        "invalid_input",
        "putStreamUnhashed takes a maxSize, a non-negative integer",
        {
          details: { operation, maxSize },
        },
      );
    }
    const tempDir = options?.tempDir;
    if (tempDir !== undefined && (typeof tempDir !== "string" || tempDir === "")) {
      throw new StoreError("invalid_input", "putStreamUnhashed takes a tempDir, a folder path", {
        details: { operation, tempDir },
      });
    }
    const refresh = options?.refresh;
    if (refresh !== undefined && typeof refresh !== "boolean") {
      throw new StoreError("invalid_input", "putStreamUnhashed takes refresh, true or false", {
        details: { operation },
      });
    }
    requireWrite();
    const dir = tempDir ?? tmpdir();
    const temp = join(dir, `.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      try {
        handle = await open(temp, "wx");
      } catch (error) {
        throw tempFailure(error, dir);
      }
      const source = stream.getReader();
      reader = source;
      const digest = createHash("sha256");
      let count = 0;
      for (;;) {
        let result: Awaited<ReturnType<typeof source.read>>;
        try {
          result = await raceAbort(signal, () => source.read());
        } catch (error) {
          throwIfAborted(signal);
          throw sourceFailure(error, { operation });
        }
        if (result.done) break;
        count += result.value.length;
        if (maxSize !== undefined && count > maxSize) {
          throw new StoreError("invalid_input", "The stream is longer than maxSize", {
            details: { operation, maxSize },
          });
        }
        digest.update(result.value);
        try {
          let written = 0;
          while (written < result.value.length) {
            written += (await handle.write(result.value, written)).bytesWritten;
          }
        } catch (error) {
          throw tempFailure(error, dir);
        }
      }
      await handle.close().catch((error) => {
        throw tempFailure(error, dir);
      });
      handle = undefined;
      const hash = digest.digest("hex");
      // Sent under the stream's hash and size, so bytes that differ from them fail hash_mismatch;
      // each call to the source reopens the file, so a backend can restart the write.
      await sendReopenable(
        store,
        hash,
        () => Readable.toWeb(createReadStream(temp)) as ReadableStream<Uint8Array>,
        count,
        signal,
        refresh,
      );
      return { hash, size: count };
    } catch (error) {
      // Not awaited: a source whose cancel never settles must not hold the call or the temporary file.
      reader?.cancel(signal?.aborted ? signal.reason : error).catch(noop);
      throwIfAborted(signal);
      throw error;
    } finally {
      await handle?.close().catch(noop);
      await rm(temp, { force: true }).catch(noop);
    }
  };

  return store;
}

/** Opens stores by URI through registered adapters; credential sources are asked in registration order. */
export class StoreRegistry extends CoreStoreRegistry {
  #opening: { backend?: StoreBackend } | undefined;

  override registerAdapter(adapter: StoreAdapter): this {
    return super.registerAdapter({
      scheme: adapter.scheme,
      open: async (uri, context) => {
        // Read before any await: the core registry calls open synchronously from its own open.
        const slot = this.#opening;
        const backend = await adapter.open(uri, context);
        if (slot) slot.backend = backend;
        return backend;
      },
    });
  }

  override async open(uri: string): Promise<BlobStore> {
    const slot: { backend?: StoreBackend } = {};
    this.#opening = slot;
    let opening: Promise<core.BlobStore>;
    try {
      opening = super.open(uri);
    } finally {
      this.#opening = undefined;
    }
    return extendStore(await opening, slot.backend);
  }
}

/** Opens a store by URI with the built-in adapters plus the ones given; needs no server. */
export async function openBlobStore(
  uri: string,
  options: OpenBlobStoreOptions = {},
): Promise<BlobStore> {
  const registry = new StoreRegistry({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.maxGetBytes === undefined ? {} : { maxGetBytes: options.maxGetBytes }),
  });
  for (const adapter of options.adapters ?? []) registry.registerAdapter(adapter);
  for (const source of options.credentialSources ?? []) registry.registerCredentialSource(source);
  return registry.open(uri);
}
