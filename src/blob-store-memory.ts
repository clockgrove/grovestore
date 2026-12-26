import { createHash, randomUUID } from "node:crypto";
import {
  checkRemoveCondition,
  type CallOptions,
  type ListOptions,
  type OperationReport,
  type PartUpload,
  type StoredPart,
  type RecordStore,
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

  const recordMap = new Map<string, Uint8Array>();
  let sortedKeys: string[] | undefined;
  const records: RecordStore = {
    async put(key, bytes, options) {
      options?.signal?.throwIfAborted();
      if (!recordMap.has(key)) sortedKeys = undefined;
      recordMap.set(key, bytes.slice());
    },
    async get(key, options) {
      options?.signal?.throwIfAborted();
      return recordMap.get(key)?.slice();
    },
    async list(prefix, options) {
      options?.signal?.throwIfAborted();
      sortedKeys ??= [...recordMap.keys()].sort();
      const limit = Math.max(1, Math.min(options?.limit ?? 1000, 1000));
      const from = options?.cursor ?? options?.after;
      const keys: string[] = [];
      let more = false;
      for (const key of sortedKeys) {
        if (!key.startsWith(prefix) || (from !== undefined && key <= from)) continue;
        if (keys.length === limit) {
          more = true;
          break;
        }
        keys.push(key);
      }
      return more ? { keys, cursor: keys[keys.length - 1] } : { keys };
    },
    async remove(key, options) {
      options?.signal?.throwIfAborted();
      if (recordMap.delete(key)) sortedKeys = undefined;
    },
  };

  async function* list(options?: ListOptions) {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const after = options?.after;
    for (const hash of [...blobs.keys()].sort()) {
      if (after !== undefined && hash <= after) continue;
      signal?.throwIfAborted();
      yield hash;
    }
  }

  async function remove(hash: string, options?: CallOptions) {
    options?.signal?.throwIfAborted();
    return blobs.delete(hash);
  }

  const uploads = new Map<string, Map<number, Uint8Array>>();
  const upload = (hash: string, id: string) => {
    const held = uploads.get(`${hash}:${id}`);
    if (!held) {
      throw new StoreError("not_found", "The upload is not in the store", { details: { hash } });
    }
    return held;
  };
  const parts: PartUpload = {
    minPartBytes: 1,
    maxPartBytes: 5 * 1024 ** 3,
    maxParts: 10000,
    removesParts: true,
    async begin(hash, _size, options) {
      options?.signal?.throwIfAborted();
      const id = randomUUID();
      uploads.set(`${hash}:${id}`, new Map());
      return id;
    },
    async listParts(hash, id, options) {
      options?.signal?.throwIfAborted();
      return [...upload(hash, id)].map(
        ([number, bytes]): StoredPart => ({
          number,
          size: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          md5: createHash("md5").update(bytes).digest("hex"),
        }),
      );
    },
    async sendPart(hash, id, part, options) {
      options?.signal?.throwIfAborted();
      upload(hash, id).set(part.number, part.bytes.slice());
    },
    async complete(hash, id, all, options) {
      options?.signal?.throwIfAborted();
      const held = upload(hash, id);
      const chunks = all.map((part) => held.get(part.number));
      if (chunks.some((chunk) => chunk === undefined)) {
        throw new StoreError("invalid_input", "A part is missing", { details: { hash } });
      }
      const present = blobs.has(hash);
      if (!present || options?.refresh) {
        commit(hash, new Uint8Array(Buffer.concat(chunks as Uint8Array[])));
      }
      uploads.delete(`${hash}:${id}`);
      if (present && !options?.refresh) return "held";
    },
    async abandon(hash, id, options) {
      options?.signal?.throwIfAborted();
      return uploads.delete(`${hash}:${id}`);
    },
  };

  return {
    parts,
    records,
    resumesList: true,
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
    async *listEntries(options?: ListOptions) {
      for await (const hash of list(options)) {
        const blob = blobs.get(hash);
        if (blob) yield { hash, identity: { ...blob.identity }, size: blob.bytes.length };
      }
    },
    async writeIdentity(hash, options) {
      options?.signal?.throwIfAborted();
      const blob = blobs.get(hash);
      return blob && { ...blob.identity };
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
