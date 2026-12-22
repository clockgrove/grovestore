import { createHash, randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { azAdapter } from "./blob-store-az.ts";
import type * as core from "./blob-store-core.ts";
import {
  type CallOptions,
  isStoreError,
  StoreRegistry as CoreStoreRegistry,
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

/** What an adapter returns from open(); the registry wraps it into a BlobStore. */
export interface StoreBackend extends core.StoreBackend {
  /** The registry verifies the hash at the end of the stream. */
  getStream?(
    hash: string,
    options?: CallOptions & {
      /** Set by a limited `get`: a backend that learns the size up front may fail `unsupported` instead of streaming. */
      maxBytes?: number;
    },
  ): Promise<ReadableStream<Uint8Array>>;
}

export interface AdapterContext extends core.AdapterContext {
  /** The largest blob `get` reads into memory; unset means no limit. */
  maxGetBytes?: number;
}

export interface StoreAdapter {
  readonly scheme: string;
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

export interface StoreRegistryOptions extends core.StoreRegistryOptions {
  /** The largest blob `get` reads into memory, a positive safe integer; default no limit. */
  maxGetBytes?: number;
}

export interface OpenBlobStoreOptions extends core.OpenBlobStoreOptions {
  adapters?: StoreAdapter[];
  maxGetBytes?: number;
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

function checkMaxGetBytes(n: unknown): number | undefined {
  if (n === undefined) return undefined;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) {
    throw new StoreError("invalid_input", "maxGetBytes is a positive safe integer", {
      details: { maxGetBytes: n },
    });
  }
  return n;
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

export function tooLarge(hash: string, max: number): StoreError {
  return new StoreError(
    "unsupported",
    `The blob is larger than maxGetBytes (${max}); read it with getStream or getFile`,
    { details: { operation: "get", hash, maxGetBytes: max } },
  );
}

/** The signals of limited `get` calls, with their limit, so the backend's getStream is told `maxBytes`. */
const limited = new WeakMap<AbortSignal, number>();

/** Adds putStreamUnhashed and, with `maxGetBytes`, the limited `get` to a store the core registry opened. */
function extendStore(
  base: core.BlobStore,
  backend: StoreBackend | undefined,
  maxGetBytes?: number,
): BlobStore {
  const store = base as BlobStore;

  function requireWrite(): void {
    if (backend && backend.put === undefined && backend.putStream === undefined) {
      const scheme = new URL(store.uri).protocol.slice(0, -1);
      throw new StoreError("unsupported", `The ${scheme} store does not accept writes`, {
        details: { operation: "put" },
      });
    }
  }

  async function openVerified(
    hash: string,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<ReadableStream<Uint8Array>> {
    const marked = signal ? AbortSignal.any([signal]) : new AbortController().signal;
    limited.set(marked, maxBytes);
    return store.getStream(hash, { signal: marked });
  }

  async function readCapped(
    hash: string,
    signal: AbortSignal | undefined,
    max: number,
  ): Promise<Uint8Array> {
    const reader = (await openVerified(hash, signal, max)).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > max) {
        reader.cancel().catch(noop);
        throw tooLarge(hash, max);
      }
      chunks.push(next.value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.byteLength;
    }
    return out;
  }

  if (maxGetBytes !== undefined) {
    store.get = async (hash, options) => readCapped(hash, options?.signal, maxGetBytes);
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
      // Sent as putFile sends, which checks the file against its hash and size again.
      await store.putFile(temp, signal ? { signal } : undefined);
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
  readonly #maxGetBytes: number | undefined;
  #opening: { backend?: StoreBackend } | undefined;

  constructor(options: StoreRegistryOptions = {}) {
    const maxGetBytes = checkMaxGetBytes(options.maxGetBytes);
    super(options);
    this.#maxGetBytes = maxGetBytes;
  }

  override registerAdapter(adapter: StoreAdapter): this {
    return super.registerAdapter({
      scheme: adapter.scheme,
      open: async (uri, context) => {
        // Read before any await: the core registry calls open synchronously from its own open.
        const slot = this.#opening;
        const max = this.#maxGetBytes;
        const backend = await adapter.open(
          uri,
          max === undefined ? context : { ...context, maxGetBytes: max },
        );
        const { getStream } = backend;
        if (max !== undefined && getStream) {
          backend.getStream = function (this: StoreBackend, hash, options) {
            const maxBytes = options?.signal ? limited.get(options.signal) : undefined;
            return getStream.call(
              this,
              hash,
              maxBytes === undefined ? options : { ...options, maxBytes },
            );
          };
        }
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
    return extendStore(await opening, slot.backend, this.#maxGetBytes);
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
