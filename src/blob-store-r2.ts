import { storeAddress } from "./blob-store-address.ts";
import {
  type BlobStat,
  type ByteRange,
  bytesStream,
  type CallOptions,
  checkRemoveCondition,
  collect,
  includesRemovalMarkers,
  type ListOptions,
  type OperationReport,
  type PutOptions,
  type PutStreamOptions,
  type RangeRead,
  type RecordStore,
  removalMarker,
  type RemoveCondition,
  type RemoveResult,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  type StoreOperation,
  type StreamSource,
  type WriteIdentity,
} from "./blob-store-core.ts";
import { continuation } from "./listing-continuation.ts";

/** The part of a Workers R2 object the adapter reads. */
export interface R2ObjectInfo {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly uploaded: Date;
  readonly customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyInfo extends R2ObjectInfo {
  readonly body: ReadableStream;
}

export interface R2ConditionalInfo {
  etagMatches?: string;
  etagDoesNotMatch?: string;
  uploadedBefore?: Date;
  uploadedAfter?: Date;
}

export interface R2ListResult {
  readonly objects: readonly R2ObjectInfo[];
  readonly truncated: boolean;
  readonly cursor?: string;
}

/** The methods of a Workers R2 bucket binding that the `r2` adapter calls; a real `R2Bucket` fits it. */
export interface R2BucketBinding {
  head(key: string): Promise<R2ObjectInfo | null>;
  get(
    key: string,
    options?: { range?: { offset?: number; length?: number } },
  ): Promise<R2ObjectBodyInfo | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { onlyIf?: R2ConditionalInfo; customMetadata?: Record<string, string> },
  ): Promise<R2ObjectInfo | null>;
  delete(keys: string): Promise<void>;
  list(options?: {
    prefix?: string;
    cursor?: string;
    startAfter?: string;
    limit?: number;
    include?: ("httpMetadata" | "customMetadata")[];
  }): Promise<R2ListResult>;
}

const MARKER = "grovestore-removing";
const WRITE_BOUND_MS = 12_000;
const MAX_WRITE_BYTES = 5 * 1024 ** 3;
const MAX_KEY_BYTES = 1024;
const HASH = /^[0-9a-f]{64}$/;

const isMarker = (object: R2ObjectInfo) => object.customMetadata?.[MARKER] === "1";

const notFound = (hash: string) =>
  new StoreError("not_found", "The blob is not in the store", { details: { hash } });

function parseUri(uri: URL) {
  const shown = `r2://${uri.host}${uri.pathname}`;
  const bad = (message: string) =>
    new StoreError("invalid_input", message, { details: { uri: shown } });
  if (uri.username !== "" || uri.password !== "") {
    throw bad("An r2 store URI takes no username or password");
  }
  if (uri.hash !== "" || uri.href.includes("#")) throw bad("An r2 store URI takes no fragment");
  if (uri.host === "") throw bad("An r2 store URI names a label: r2://<bucket>/<prefix>");
  try {
    return { ...storeAddress(uri), shown };
  } catch {
    throw bad("An r2 store URI's prefix is not valid percent-encoding");
  }
}

const identityOf = (object: R2ObjectInfo): WriteIdentity => ({
  modifiedAt: object.uploaded.getTime(),
  etag: object.etag,
  generation: object.version,
});

function openR2(bucket: R2BucketBinding, uri: URL): StoreBackend {
  const { blobRoot: listPrefix, metadataRoot: recordRoot, shown } = parseUri(uri);
  const keyOf = (hash: string) => listPrefix + hash;

  async function call<T>(
    operation: string,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    try {
      return await run();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof StoreError) throw error;
      throw new StoreError(
        "unavailable",
        `The r2 binding for ${shown} failed during ${operation}`,
        { cause: error, details: { store: shown, operation } },
      );
    }
  }

  const markerBody = () => crypto.getRandomValues(new Uint8Array(16));
  const markerOptions = { [MARKER]: "1" };

  async function sleep(ms: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  const head = (hash: string, operation: string, signal?: AbortSignal) =>
    call(operation, signal, () => bucket.head(keyOf(hash)));

  const present = async (hash: string, operation: string, signal?: AbortSignal) => {
    const object = await head(hash, operation, signal);
    return object && !isMarker(object) ? object : null;
  };

  async function write(
    hash: string,
    body: () => ArrayBuffer | ArrayBufferView | ReadableStream,
    size: number,
    options: PutOptions | undefined,
  ) {
    const signal = options?.signal;
    const key = keyOf(hash);
    const deadline = Date.now() + WRITE_BOUND_MS;
    let wait = 50;
    for (;;) {
      const created = await call("put", signal, () =>
        bucket.put(key, body(), { onlyIf: { etagDoesNotMatch: "*" } }),
      );
      if (created) return;
      const held = await call("put", signal, () => bucket.head(key));
      if (!held) {
        if (Date.now() > deadline) throw unavailable("put");
        continue;
      }
      if (isMarker(held)) {
        // A delayed delete could take a replacement blob. Only a sweep may reclaim a stranded marker.
        if (Date.now() + wait > deadline) throw unavailable("put");
        await sleep(wait, signal);
        wait = Math.min(wait * 2, 1000);
        continue;
      }
      if (held.size !== size) {
        throw new StoreError(
          "hash_mismatch",
          `The object ${key} in ${shown} exists with a different size, so it is damaged; remove it and store the blob again`,
          { details: { store: shown, operation: "put", size, actualSize: held.size } },
        );
      }
      if (options?.refresh !== true) return;
      const t = held.uploaded.getTime();
      const refreshed = await call("put", signal, () =>
        bucket.put(key, body(), {
          onlyIf: { uploadedAfter: new Date(t - 1), uploadedBefore: new Date(t + 1) },
        }),
      );
      if (refreshed) return;
      if (Date.now() > deadline) throw unavailable("put");
    }
  }

  const unavailable = (operation: string) =>
    new StoreError(
      "unavailable",
      `A removal marker blocks the write to ${shown}. If the removal stopped, apps with named files can run files.sweep({ delete: true }). Without names, do not sweep. With exclusive access to the key, verify ${MARKER}="1" in its custom metadata before deleting that key.`,
      { details: { store: shown, operation } },
    );

  async function open(hash: string, operation: string, options?: CallOptions, range?: ByteRange) {
    const object = await call(operation, options?.signal, () =>
      bucket.get(keyOf(hash), range ? { range } : undefined),
    );
    if (!object || isMarker(object)) throw notFound(hash);
    return object;
  }

  async function* entries(options?: ListOptions) {
    const signal = options?.signal;
    let cursor: string | undefined;
    do {
      const page = await call("list", signal, () =>
        bucket.list({
          prefix: listPrefix,
          include: ["customMetadata"],
          ...(cursor === undefined ? {} : { cursor }),
          ...(cursor === undefined && options?.after !== undefined
            ? { startAfter: listPrefix + options.after }
            : {}),
        }),
      );
      cursor = continuation(page.truncated, page.cursor, cursor, { store: shown });
      for (const object of page.objects) {
        signal?.throwIfAborted();
        const hash = object.key.slice(listPrefix.length);
        if (!HASH.test(hash)) continue;
        const marked = isMarker(object);
        if (marked && !includesRemovalMarkers(options)) continue;
        yield {
          hash,
          identity: identityOf(object),
          size: object.size,
          ...(marked ? { [removalMarker]: true } : {}),
        };
      }
    } while (cursor !== undefined);
  }

  async function remove(hash: string, options?: CallOptions) {
    // A marker reads as absent and is left to the removal that put it there.
    const object = await present(hash, "remove", options?.signal);
    if (!object) return false;
    await call("remove", options?.signal, () => bucket.delete(keyOf(hash)));
    return true;
  }

  const records: RecordStore = {
    maxKeyLength: MAX_KEY_BYTES - new TextEncoder().encode(recordRoot).length,
    async put(key, bytes, { signal } = {}) {
      await call("put", signal, () => bucket.put(recordRoot + key, bytes.slice()));
    },
    get: (key, { signal } = {}) =>
      call("get", signal, async () => {
        const object = await bucket.get(recordRoot + key);
        return object
          ? await collect(object.body as ReadableStream<Uint8Array>, signal)
          : undefined;
      }),
    async list(listed, { signal, cursor, after, limit } = {}) {
      const page = await call("list", signal, () =>
        bucket.list({
          prefix: recordRoot + listed,
          limit: Math.max(1, Math.min(limit ?? 1000, 1000)),
          ...(cursor !== undefined
            ? { cursor }
            : after !== undefined
              ? { startAfter: recordRoot + after }
              : {}),
        }),
      );
      const keys = page.objects.map((object) => object.key.slice(recordRoot.length));
      const next = continuation(page.truncated, page.cursor, cursor, { store: shown });
      return next === undefined ? { keys } : { keys, cursor: next };
    },
    remove: (key, { signal } = {}) => call("remove", signal, () => bucket.delete(recordRoot + key)),
  };

  return {
    records,
    async describe(options) {
      options?.signal?.throwIfAborted();
      const report: OperationReport = { state: "allowed", learnedBy: "adapter" };
      const operations: Partial<Record<StoreOperation, OperationReport>> = {
        get: report,
        has: { ...report },
        list: { ...report },
        put: { ...report },
        remove: { ...report },
      };
      return { identity: `r2 binding ${uri.host}`, auth: "identity", operations };
    },
    async get(hash, options) {
      const object = await open(hash, "get", options);
      return call("get", options?.signal, () =>
        collect(object.body as ReadableStream<Uint8Array>, options?.signal),
      );
    },
    async has(hash, options) {
      return (await present(hash, "has", options?.signal)) !== null;
    },
    async stat(hash, options): Promise<BlobStat> {
      const object = await present(hash, "stat", options?.signal);
      if (!object) throw notFound(hash);
      return { size: object.size, modifiedAt: object.uploaded.getTime() };
    },
    async put(hash, bytes, options) {
      await write(hash, () => bytes.slice(), bytes.length, options);
    },
    async putStream(hash, source: StreamSource, options: PutStreamOptions) {
      if (options.size > MAX_WRITE_BYTES) {
        throw new StoreError("unsupported", "An r2 binding writes a blob of at most 5 GiB", {
          details: { store: shown, operation: "put", size: options.size },
        });
      }
      options.signal?.throwIfAborted();
      const Fixed = (globalThis as { FixedLengthStream?: new (size: number) => TransformStream })
        .FixedLengthStream;
      if (Fixed) {
        // A source that fails (wrong bytes, a broken read) fails the write with its own error, not the binding's.
        let failed: { error: unknown } | undefined;
        const watched = () => {
          const reader = source().getReader();
          return new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) controller.close();
                else controller.enqueue(value);
              } catch (error) {
                failed = { error };
                controller.error(error);
              }
            },
            cancel: (reason) => reader.cancel(reason),
          }).pipeThrough(new Fixed(options.size)) as ReadableStream;
        };
        try {
          await write(hash, watched, options.size, options);
        } catch (error) {
          if (failed && !options.signal?.aborted) throw failed.error;
          throw error;
        }
        return;
      }
      const bytes = await collect(source(), options.signal);
      await write(hash, () => bytes.slice(), bytes.length, options);
    },
    async getStream(hash, options) {
      const object = await open(hash, "get", options);
      return object.body as ReadableStream<Uint8Array>;
    },
    async getRange(hash, { offset, length }, options): Promise<RangeRead> {
      const object = await present(hash, "get", options?.signal);
      if (!object) throw notFound(hash);
      const end = length === undefined ? object.size : Math.min(object.size, offset + length);
      const from = Math.min(offset, end);
      if (end <= from) return { stream: bytesStream(new Uint8Array()), start: offset };
      const slice = await open(hash, "get", options, { offset: from, length: end - from });
      return { stream: slice.body as ReadableStream<Uint8Array>, start: from };
    },
    async *list(options) {
      for await (const entry of entries(options)) yield entry.hash;
    },
    listEntries: entries,
    remove,
    async writeIdentity(hash, options) {
      const object = await present(hash, "stat", options?.signal);
      return object ? identityOf(object) : undefined;
    },
    async removeIf(hash, condition: RemoveCondition, options): Promise<RemoveResult> {
      const signal = options?.signal;
      const key = keyOf(hash);
      const kept = (reason: "missing" | "changed"): RemoveResult => ({ status: "kept", reason });
      const checked = await head(hash, "remove", signal);
      if (!checked) return kept("missing");
      if (includesRemovalMarkers(options)) {
        if (
          !isMarker(checked) ||
          !("unchangedSince" in condition) ||
          checkRemoveCondition(identityOf(checked), condition)
        )
          return kept("changed");
        // R2 cannot condition delete. Never retry after an ambiguous result.
        await call("remove", signal, () => bucket.delete(key));
        return { status: "removed" };
      }
      if (isMarker(checked)) return kept("missing");
      const reason = checkRemoveCondition(identityOf(checked), condition);
      if (reason) return { status: "kept", reason };
      const t = checked.uploaded.getTime();
      const marker = await call("remove", signal, () =>
        bucket.put(key, markerBody(), {
          customMetadata: markerOptions,
          onlyIf: { uploadedAfter: new Date(t - 1), uploadedBefore: new Date(t + 1) },
        }),
      );
      if (!marker) {
        const again = await head(hash, "remove", signal);
        return !again || isMarker(again) ? kept("missing") : kept("changed");
      }
      // Writers wait for this delete. The sweep window must cover the whole removal, including retries.
      for (let attempt = 1; ; attempt++) {
        try {
          await call("remove", undefined, () => bucket.delete(key));
          break;
        } catch (error) {
          if (attempt === 3) throw error;
        }
      }
      return { status: "removed" };
    },
    resumesList: true,
  };
}

/** Serves `r2://<label>/<prefix>` stores over a Cloudflare Workers R2 bucket binding, with the same keys as an `s3` store on that bucket. */
export function createR2Adapter(bucket: R2BucketBinding): StoreAdapter {
  return { scheme: "r2", open: (uri) => openR2(bucket, uri) };
}
