import { PASS_ON_KINDS, bestReport, describeAll, joinedIdentity } from "./blob-store-combine.ts";
import { memoryAdapter } from "./blob-store-memory.ts";
import {
  type BlobStore,
  type ByteRange,
  type CallOptions,
  type OperationReport,
  type StoreAdapter,
  type StoreBackend,
  type StoreDescription,
  StoreError,
  type StoreOperation,
  StoreRegistry,
  bytesStream,
} from "./blob-store-core.ts";

/** Options of createCacheAdapter. */
export interface CacheStoreOptions {
  /** The store that holds every blob; the cache store lists and removes through it. */
  origin: BlobStore;
  /** Where recent blobs are kept, typically a `file:` folder. It must offer `listEntries` and `remove`. Default: a store in memory. */
  cache?: BlobStore;
  /** The most bytes the cache keeps, a positive safe integer; the least recently used blobs are removed past it. */
  maxBytes: number;
  /** The largest blob the cache keeps, a positive safe integer at most `maxBytes`; default `maxBytes`. */
  maxBlobBytes?: number;
  /** The scheme the adapter opens; default "cache". The URI path is ignored. */
  scheme?: string;
}

function positiveInteger(option: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new StoreError("invalid_input", `${option} must be a positive safe integer`, {
      details: { option },
    });
  }
  return value;
}

/** An adapter that serves blobs from `origin` and keeps recent ones in a cache store within a size limit. A cached blob is read back through the cache store's own check, and one that fails it is read from the origin again. Listing, writes and removals go to the origin. Open it with `openBlobStore("cache:", { adapters: [adapter] })`. */
export function createCacheAdapter(options: CacheStoreOptions): StoreAdapter {
  const { origin, scheme = "cache" } = options;
  const maxBytes = positiveInteger("maxBytes", options.maxBytes);
  const maxBlobBytes =
    options.maxBlobBytes === undefined
      ? maxBytes
      : positiveInteger("maxBlobBytes", options.maxBlobBytes);
  if (maxBlobBytes > maxBytes) {
    throw new StoreError("invalid_input", "maxBlobBytes must not exceed maxBytes", {
      details: { option: "maxBlobBytes" },
    });
  }

  // Least recently used first; shared by every open of this adapter.
  const index = new Map<string, number>();
  let total = 0;
  let setup: Promise<BlobStore> | undefined;

  function ready(): Promise<BlobStore> {
    setup ??= seed().catch((error) => {
      setup = undefined;
      throw error;
    });
    return setup;
  }

  async function seed(): Promise<BlobStore> {
    let cache = options.cache;
    if (!cache) {
      const registry = new StoreRegistry({ builtIns: false }).registerAdapter(memoryAdapter);
      cache = await registry.open("memory:");
    }
    if (!cache.listEntries || !cache.remove) {
      throw new StoreError("invalid_input", "A cache store must offer listEntries and remove", {
        details: { option: "cache" },
      });
    }
    const held: { hash: string; size: number; modifiedAt: number }[] = [];
    for await (const entry of cache.listEntries()) {
      const size = entry.size ?? (await cache.stat(entry.hash)).size;
      held.push({ hash: entry.hash, size, modifiedAt: entry.identity.modifiedAt });
    }
    held.sort((a, b) => a.modifiedAt - b.modifiedAt);
    for (const { hash, size } of held) touch(hash, size);
    await evict(cache);
    return cache;
  }

  function touch(hash: string, size: number): void {
    total -= index.get(hash) ?? 0;
    index.delete(hash);
    index.set(hash, size);
    total += size;
  }

  /** Removes the least recently used blobs until the cache keeps to `maxBytes`; one whose copy could not be removed stays counted. */
  async function evict(cache: BlobStore): Promise<void> {
    for (const hash of [...index.keys()]) {
      if (total <= maxBytes) return;
      await drop(cache, hash).catch(() => {});
    }
  }

  /** Removes the cached copy and only then forgets it, so the index counts every copy the cache still holds. */
  async function drop(cache: BlobStore, hash: string): Promise<void> {
    await (cache.remove as NonNullable<BlobStore["remove"]>)(hash);
    total -= index.get(hash) ?? 0;
    index.delete(hash);
  }

  /** The verified bytes of an indexed blob, or undefined when the cache lacks it or holds damaged bytes. */
  async function readCached(
    cache: BlobStore,
    hash: string,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array | undefined> {
    if (!index.has(hash)) return undefined;
    try {
      const bytes = await cache.get(hash, { signal });
      if (index.has(hash)) touch(hash, bytes.length);
      return bytes;
    } catch (error) {
      if (!(error instanceof StoreError) || !PASS_ON_KINDS.has(error.kind)) throw error;
      // An unavailable cache keeps its copy (and its count); a damaged or missing one is removed.
      if (error.kind !== "unavailable") await drop(cache, hash).catch(() => {});
      return undefined;
    }
  }

  async function fill(
    cache: BlobStore,
    hash: string,
    bytes: Uint8Array,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (bytes.length > maxBlobBytes) return;
    try {
      const stored = await cache.put(bytes, { signal });
      if (stored !== hash) {
        await drop(cache, stored);
        return;
      }
      touch(hash, bytes.length);
      await evict(cache);
    } catch {
      if (signal?.aborted) throw signal.reason;
    }
  }

  async function read(cache: BlobStore, hash: string, signal: AbortSignal | undefined) {
    const cached = await readCached(cache, hash, signal);
    if (cached) return cached;
    const bytes = await origin.get(hash, { signal });
    await fill(cache, hash, bytes, signal);
    return bytes;
  }

  return {
    scheme,
    async open(): Promise<StoreBackend> {
      const cache = await ready();
      const originDescription = (await describeAll([origin]))[0] as StoreDescription;
      const resumesList = originDescription.operations.list.resumes === true;

      const backend: StoreBackend = {
        async describe(callOptions) {
          const [first, second] = (await describeAll([origin, cache], callOptions?.signal)) as [
            StoreDescription,
            StoreDescription,
          ];
          const none: OperationReport = { state: "unsupported", learnedBy: "adapter" };
          const put = first.operations.put;
          return {
            identity: joinedIdentity([first, second]),
            auth: first.auth,
            operations: {
              get: bestReport([first.operations.get, second.operations.get]),
              has: first.operations.has,
              put: { state: put.state, learnedBy: put.learnedBy },
              list: first.operations.list,
              remove: first.operations.remove,
              share: none,
              upload: none,
            },
          };
        },
        get: (hash, callOptions) => read(cache, hash, callOptions?.signal),
        async has(hash, callOptions) {
          if (index.has(hash)) return true;
          return origin.has(hash, { signal: callOptions?.signal });
        },
        async stat(hash, callOptions) {
          const signal = callOptions?.signal;
          if (index.has(hash)) {
            try {
              return await cache.stat(hash, { signal });
            } catch {
              signal?.throwIfAborted();
            }
          }
          return origin.stat(hash, { signal });
        },
        async put(hash, bytes, putOptions) {
          const { signal, refresh } = putOptions ?? {};
          await origin.put(bytes, { signal, refresh });
          await fill(cache, hash, bytes, signal);
        },
        async putStream(hash, source, putOptions) {
          const { size, signal, refresh } = putOptions;
          await origin.putStream(hash, source(), { size, signal, refresh });
        },
        async getStream(hash, readOptions) {
          const signal = readOptions?.signal;
          const cached = await readCached(cache, hash, signal);
          if (cached) return bytesStream(cached);
          const reader = (await origin.getStream(hash, { signal })).getReader();
          const chunks: Uint8Array[] = [];
          let length = 0;
          let whole = true;
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              const next = await reader.read();
              if (!next.done) {
                if (whole) {
                  length += next.value.length;
                  if (length > maxBlobBytes) {
                    whole = false;
                    chunks.length = 0;
                  } else chunks.push(next.value);
                }
                controller.enqueue(next.value);
                return;
              }
              if (whole) {
                const bytes = new Uint8Array(length);
                let offset = 0;
                for (const chunk of chunks) {
                  bytes.set(chunk, offset);
                  offset += chunk.length;
                }
                await fill(cache, hash, bytes, signal);
              }
              controller.close();
            },
            cancel: (reason) => reader.cancel(reason),
          });
        },
        ...(origin.getRangeUnverified
          ? {
              async getRange(hash: string, range: ByteRange, callOptions?: CallOptions) {
                const signal = callOptions?.signal;
                const cached = await readCached(cache, hash, signal);
                if (cached) {
                  const end = range.length === undefined ? undefined : range.offset + range.length;
                  return {
                    stream: bytesStream(cached.slice(range.offset, end)),
                    start: range.offset,
                  };
                }
                const stream = await (
                  origin.getRangeUnverified as NonNullable<BlobStore["getRangeUnverified"]>
                )(hash, range, { signal });
                return { stream, start: range.offset };
              },
            }
          : {}),
        ...(origin.remove
          ? {
              async remove(hash: string, callOptions?: CallOptions) {
                const removed = await (origin.remove as NonNullable<BlobStore["remove"]>)(hash, {
                  signal: callOptions?.signal,
                });
                // The cache's error is thrown, so the caller knows a copy is still held; removing again finishes it.
                await drop(cache, hash);
                return removed;
              },
            }
          : {}),
        ...(origin.list
          ? { list: (listOptions) => (origin.list as NonNullable<BlobStore["list"]>)(listOptions) }
          : {}),
        ...(origin.listEntries
          ? {
              listEntries: (listOptions) =>
                (origin.listEntries as NonNullable<BlobStore["listEntries"]>)(listOptions),
            }
          : {}),
        resumesList,
      };
      return backend;
    },
  };
}
