import { createHash } from "node:crypto";
import {
  type BlobStore,
  type CallOptions,
  type ProgressCallback,
  type PutSource,
  type ReadOptions,
  type TempFile,
  sourceFailure,
  StoreError,
  tempFailure,
  tempFiles,
  verified,
} from "./blob-store-core.ts";

type Bytes = ReadableStream<Uint8Array>;

export interface GzipStored {
  hash: string;
  size: number;
  encoding?: "gzip";
  originalHash?: string;
  originalSize?: number;
}

export interface GzipOptions extends CallOptions {
  maxSize?: number;
  tempDir?: string;
  onProgress?: ProgressCallback;
}

const gzipOf = (stream: Bytes): Bytes =>
  stream.pipeThrough(
    new CompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );

function streamOf(bytes: Uint8Array): Bytes {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Reads the content once, measuring it and its gzip; the gzip is never held. */
async function measure(
  open: () => Bytes,
  maxSize: number | undefined,
  signal: AbortSignal | undefined,
) {
  const source = open().getReader();
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const original = createHash("sha256");
  const packed = createHash("sha256");
  let originalSize = 0;
  let gzipSize = 0;
  const drain = (async () => {
    const reader = cs.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      packed.update(value);
      gzipSize += value.length;
    }
  })();
  drain.catch(() => {});
  try {
    for (;;) {
      signal?.throwIfAborted();
      let result: Awaited<ReturnType<typeof source.read>>;
      try {
        result = await source.read();
      } catch (error) {
        signal?.throwIfAborted();
        throw sourceFailure(error, { operation: "put" });
      }
      if (result.done) break;
      originalSize += result.value.length;
      if (maxSize !== undefined && originalSize > maxSize) {
        throw new StoreError("invalid_input", "The source is longer than maxSize", {
          details: { operation: "put", maxSize },
        });
      }
      original.update(result.value);
      await writer.write(result.value as Uint8Array<ArrayBuffer>);
    }
    await writer.close();
    await drain;
  } catch (error) {
    source.cancel(error).catch(() => {});
    writer.abort(error).catch(() => {});
    throw error;
  }
  return {
    originalHash: original.digest("hex"),
    originalSize,
    gzipHash: packed.digest("hex"),
    gzipSize,
  };
}

/** Stores the content gzip-compressed when that is smaller, else as it is, reading it twice and holding none of it. */
export async function putGzip(
  store: BlobStore,
  source: PutSource,
  options: GzipOptions & { signal?: AbortSignal },
): Promise<GzipStored> {
  const { signal, maxSize, tempDir, onProgress } = options;
  let temp: TempFile | undefined;
  try {
    let open: () => Bytes;
    if (typeof source === "string") {
      const bytes = new TextEncoder().encode(source);
      open = () => streamOf(bytes);
    } else if (source instanceof Uint8Array) {
      open = () => streamOf(source);
    } else if (source instanceof ArrayBuffer) {
      const bytes = new Uint8Array(source);
      open = () => streamOf(bytes);
    } else if (typeof Blob !== "undefined" && source instanceof Blob) {
      const blob = source;
      open = () => blob.stream() as Bytes;
    } else if (source instanceof ReadableStream) {
      if (source.locked) {
        throw new StoreError("invalid_input", "put takes a stream that is not locked", {
          details: { operation: "put" },
        });
      }
      const files = tempFiles("put");
      const reader = source.getReader();
      let dir = "";
      try {
        dir = files.dir(tempDir);
        try {
          temp = await files.create(dir);
        } catch (error) {
          throw tempFailure(error, dir);
        }
        let count = 0;
        for (;;) {
          signal?.throwIfAborted();
          let result: Awaited<ReturnType<typeof reader.read>>;
          try {
            result = await reader.read();
          } catch (error) {
            signal?.throwIfAborted();
            throw sourceFailure(error, { operation: "put" });
          }
          if (result.done) break;
          count += result.value.length;
          if (maxSize !== undefined && count > maxSize) {
            throw new StoreError("invalid_input", "The source is longer than maxSize", {
              details: { operation: "put", maxSize },
            });
          }
          try {
            await temp.write(result.value);
          } catch (error) {
            throw tempFailure(error, dir);
          }
        }
        await temp.close().catch((error) => {
          throw tempFailure(error, dir);
        });
      } catch (error) {
        reader.cancel(error).catch(() => {});
        throw error;
      }
      const file = temp;
      open = () => file.read();
    } else {
      throw new StoreError(
        "invalid_input",
        "put takes a string, Uint8Array, ArrayBuffer, Blob or ReadableStream",
        { details: { operation: "put" } },
      );
    }
    const seen = await measure(open, maxSize, signal);
    const call = { refresh: true, signal, onProgress };
    if (seen.gzipSize < seen.originalSize) {
      await store.putStream(seen.gzipHash, gzipOf(open()), { ...call, size: seen.gzipSize });
      return {
        hash: seen.gzipHash,
        size: seen.gzipSize,
        encoding: "gzip",
        originalHash: seen.originalHash,
        originalSize: seen.originalSize,
      };
    }
    await store.putStream(seen.originalHash, open(), { ...call, size: seen.originalSize });
    return { hash: seen.originalHash, size: seen.originalSize };
  } finally {
    await temp?.close().catch(() => {});
    await temp?.remove().catch(() => {});
  }
}

/** The original bytes of a stored gzip, checked against the hash and size of the original at the end. */
export async function readGzip(
  store: BlobStore,
  entry: { hash: string; originalHash: string; originalSize: number },
  options?: ReadOptions,
): Promise<Bytes> {
  const stored = await store.getStream(entry.hash, options);
  const inflated = stored.pipeThrough(
    new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
  );
  return verified(
    inflated,
    entry.originalHash,
    entry.originalSize,
    (error) =>
      error instanceof StoreError
        ? error
        : new StoreError("hash_mismatch", "The stored gzip cannot be decoded", {
            details: { hash: entry.hash },
            cause: error,
          }),
    options?.signal,
  );
}
