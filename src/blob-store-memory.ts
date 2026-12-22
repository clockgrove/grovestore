import {
  checkRemoveCondition,
  type CallOptions,
  type OperationReport,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  type StoreOperation,
  type WriteIdentity,
} from "./blob-store-core.ts";

interface Held {
  bytes: Uint8Array;
  identity: WriteIdentity;
}

const notFound = (hash: string) =>
  new StoreError("not_found", "The blob is not in the store", { details: { hash } });

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function openMemory(): StoreBackend {
  const blobs = new Map<string, Held>();
  let generation = 0;

  const held = (hash: string): Held => {
    const blob = blobs.get(hash);
    if (!blob) throw notFound(hash);
    return blob;
  };

  // A blob already held is stored again, so its write time and generation move on.
  const commit = (hash: string, bytes: Uint8Array) => {
    blobs.set(hash, {
      bytes,
      identity: { modifiedAt: Date.now(), generation: String(++generation) },
    });
  };

  async function* list(options?: CallOptions) {
    const signal = options?.signal;
    signal?.throwIfAborted();
    for (const hash of [...blobs.keys()].sort()) {
      signal?.throwIfAborted();
      yield hash;
    }
  }

  async function remove(hash: string, options?: CallOptions) {
    options?.signal?.throwIfAborted();
    return blobs.delete(hash);
  }

  return {
    async describe(options) {
      options?.signal?.throwIfAborted();
      const report: OperationReport = { state: "allowed", learnedBy: "probe" };
      const operations: Partial<Record<StoreOperation, OperationReport>> = {
        get: report,
        has: { ...report },
        list: { ...report },
        put: { ...report },
        remove: { ...report },
      };
      return { identity: "process", auth: "local", operations };
    },
    async get(hash, options) {
      options?.signal?.throwIfAborted();
      return held(hash).bytes.slice();
    },
    async has(hash, options) {
      options?.signal?.throwIfAborted();
      return blobs.has(hash);
    },
    async stat(hash, options) {
      options?.signal?.throwIfAborted();
      const blob = held(hash);
      return { size: blob.bytes.length, modifiedAt: blob.identity.modifiedAt };
    },
    async put(hash, bytes, options) {
      options?.signal?.throwIfAborted();
      commit(hash, bytes.slice());
    },
    async putStream(hash, source, options) {
      const signal = options.signal;
      signal?.throwIfAborted();
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = source().getReader();
      try {
        for (;;) {
          signal?.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.length;
        }
      } finally {
        reader.releaseLock();
      }
      signal?.throwIfAborted();
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, at);
        at += chunk.length;
      }
      commit(hash, bytes);
    },
    async getStream(hash, options) {
      options?.signal?.throwIfAborted();
      return streamOf(held(hash).bytes.slice());
    },
    async getRange(hash, { offset, length }, options) {
      options?.signal?.throwIfAborted();
      const { bytes } = held(hash);
      const end = length === undefined ? bytes.length : Math.min(bytes.length, offset + length);
      return { stream: streamOf(bytes.slice(Math.min(offset, end), end)), start: offset };
    },
    list,
    remove,
    async *listEntries(options) {
      for await (const hash of list(options)) {
        const blob = blobs.get(hash);
        if (blob) yield { hash, identity: { ...blob.identity }, size: blob.bytes.length };
      }
    },
    async removeIf(hash, condition, options) {
      options?.signal?.throwIfAborted();
      const blob = blobs.get(hash);
      if (!blob) return { status: "kept", reason: "missing" };
      const reason = checkRemoveCondition(blob.identity, condition);
      if (reason) return { status: "kept", reason };
      return (await remove(hash, options))
        ? { status: "removed" }
        : { status: "kept", reason: "missing" };
    },
  };
}

/** An in-process store: every open of a `memory:` URI is a new, empty store that shares nothing. */
export const memoryAdapter: StoreAdapter = {
  scheme: "memory",
  open: () => openMemory(),
};
