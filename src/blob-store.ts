import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { azAdapter } from "./blob-store-az.ts";
import { gsAdapter } from "./blob-store-gs.ts";
import { fileAdapter } from "./blob-store-file.ts";
import { sha256Hex as sha256 } from "./sha256.ts";
import { httpsAdapter } from "./blob-store-https.ts";
import { s3Adapter } from "./blob-store-s3.ts";

export const STORE_OPERATIONS = ["put", "get", "has", "list", "remove", "share"] as const;
export type StoreOperation = (typeof STORE_OPERATIONS)[number];

export const STORE_ERROR_KINDS = [
  "invalid_input",
  "unknown_scheme",
  "not_found",
  "hash_mismatch",
  "unauthenticated",
  "forbidden",
  "unsupported",
  "unavailable",
  "credential_failed",
  "expired",
] as const;
export type StoreErrorKind = (typeof STORE_ERROR_KINDS)[number];

/** Every failure of a store call is one of these. */
export class StoreError extends Error {
  readonly kind: StoreErrorKind;
  readonly details: Record<string, unknown>;

  constructor(
    kind: StoreErrorKind,
    message: string,
    options: { details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "StoreError";
    this.kind = kind;
    this.details = options.details ?? {};
  }
}

export const isStoreError = (e: unknown): e is StoreError => e instanceof StoreError;

export type OperationState = "allowed" | "denied" | "unsupported" | "unknown";
export type LearnedBy = "adapter" | "probe" | "credential";
export interface OperationReport {
  state: OperationState;
  learnedBy: LearnedBy;
  /** Only on `share`: the longest link, in seconds, the store can sign. */
  maxExpiresInS?: number;
}
export type CredentialKind = CredentialAnswer["kind"];
export type AuthKind = "none" | "local" | CredentialKind;

export type Versioning = "on" | "off" | "unknown";

export interface StoreDescription {
  uri: string;
  scheme: string;
  identity: string;
  auth: AuthKind;
  expiresAt?: Date;
  operations: Record<StoreOperation, OperationReport>;
  versioning?: Versioning;
}

export interface ShareOptions {
  /** How long the link should last, in seconds: a positive safe integer. */
  expiresInS: number;
}

/** A time-limited link another party can read a blob from. */
export interface SharedLink {
  url: string;
  expiresAt: Date;
  /** The life the link was signed for, in seconds. */
  expiresInS: number;
  /** Present only when the link is shorter than asked because the credential that signs it expires sooner; the link then expires with the credential. */
  limitedBy?: "credential";
}

export interface PutStreamOptions {
  /** The exact number of bytes the stream carries. */
  size: number;
}

/** Opens the body from its start; an adapter calls it again to restart a write. */
export type StreamSource = () => ReadableStream<Uint8Array>;

export interface WriteIdentity {
  /** Unix milliseconds at the precision the store reports. */
  modifiedAt: number;
  etag?: string;
  generation?: string;
}

export interface BlobStat {
  /** The blob's length in bytes. */
  size: number;
  /** Unix milliseconds of the last write, at the precision the store reports; absent when the store does not say. */
  modifiedAt?: number;
}

export interface StoreEntry {
  hash: string;
  identity: WriteIdentity;
  /** The blob's length in bytes, where the store lists it. */
  size?: number;
}

export type RemoveCondition = { notWrittenAfter: number } | { unchangedSince: WriteIdentity };
export type RemoveResult =
  { status: "removed" } | { status: "kept"; reason: "missing" | "newer" | "changed" };

function checkedCondition(condition: RemoveCondition): RemoveCondition {
  if (condition && typeof condition === "object") {
    if ("notWrittenAfter" in condition) {
      const { notWrittenAfter } = condition;
      if (!("unchangedSince" in condition) && Number.isFinite(notWrittenAfter))
        return { notWrittenAfter };
    } else if ("unchangedSince" in condition && condition.unchangedSince) {
      const { modifiedAt, etag, generation } = condition.unchangedSince;
      if (
        Number.isFinite(modifiedAt) &&
        (etag === undefined || (typeof etag === "string" && etag.length > 0)) &&
        (generation === undefined || (typeof generation === "string" && generation.length > 0))
      )
        return { unchangedSince: { modifiedAt, etag, generation } };
    }
  }
  throw new StoreError("invalid_input", "removeIf takes one cutoff or write identity", {
    details: { operation: "remove" },
  });
}

export function checkRemoveCondition(
  current: WriteIdentity,
  condition: RemoveCondition,
): "newer" | "changed" | undefined {
  if ("notWrittenAfter" in condition)
    return current.modifiedAt > condition.notWrittenAfter ? "newer" : undefined;
  const previous = condition.unchangedSince;
  if (
    current.modifiedAt !== previous.modifiedAt ||
    current.etag !== previous.etag ||
    current.generation !== previous.generation
  )
    return "changed";
}

/** A byte range of a blob: `offset` from its start, at most `length` bytes; no `length` reads to the end. */
export interface ByteRange {
  offset: number;
  length?: number;
}

/** What a backend's getRange resolves: the stream and the offset it actually begins at (0 when the server ignored the range). */
export interface RangeRead {
  stream: ReadableStream<Uint8Array>;
  start: number;
}

/** What callers use. */
export interface BlobStore {
  readonly uri: string;
  describe(): Promise<StoreDescription>;
  put(bytes: Uint8Array): Promise<string>;
  get(hash: string): Promise<Uint8Array>;
  has(hash: string): Promise<boolean>;
  /** The blob's size and, where the store keeps it, its write time, read without the blob; an absent blob fails not_found. */
  stat(hash: string): Promise<BlobStat>;
  /** Hashes while it sends; a stream that differs from `hash` or `size` fails hash_mismatch and leaves nothing under the key. */
  putStream(
    hash: string,
    stream: ReadableStream<Uint8Array>,
    options: PutStreamOptions,
  ): Promise<string>;
  /** The stream errors hash_mismatch at its end when the bytes differ from `hash`. */
  getStream(hash: string): Promise<ReadableStream<Uint8Array>>;
  /** Reads only the bytes of the range; they are NOT checked against the hash (only a whole read can be).
   * A range running past the end yields the bytes up to the end; an offset at or past the end (any range of an
   * empty blob) yields an empty stream; an absent blob fails not_found before a stream is returned; a server
   * that ignores ranges yields the same bytes, only more cross the network. Present only when the backend has getRange. */
  getRangeUnverified?(hash: string, range: ByteRange): Promise<ReadableStream<Uint8Array>>;
  /** Reads the file, stores it and returns its hash. */
  putFile(path: string): Promise<string>;
  /** Writes a temporary file beside `path` and moves it into place only after a clean end. */
  getFile(hash: string, path: string): Promise<void>;
  list?(): AsyncIterable<string>;
  listEntries?(): AsyncIterable<StoreEntry>;
  removeIf?(hash: string, condition: RemoveCondition): Promise<RemoveResult>;
  remove?(hash: string): Promise<boolean>;
  share?(hash: string, options: ShareOptions): Promise<SharedLink>;
}

/** What an adapter returns from open(); the registry wraps it into a BlobStore. */
export interface StoreBackend {
  describe(): Promise<{
    identity: string;
    auth: AuthKind;
    expiresAt?: Date;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
    versioning?: Versioning;
  }>;
  get(hash: string): Promise<Uint8Array>;
  has(hash: string): Promise<boolean>;
  put?(hash: string, bytes: Uint8Array): Promise<void>;
  /** Answers from metadata, never reads the blob; throws not_found for an absent blob.
   * A backend without it gets stat from the registry, which reads the blob. */
  stat?(hash: string): Promise<BlobStat>;
  /** The streams `source` returns are already verified by the registry: they error (hash_mismatch) at their end,
   * holding back their last chunk until the hash and size check out, so a write that ends cleanly is the right bytes.
   * The backend must make nothing visible under the key unless the stream ended cleanly. */
  putStream?(hash: string, source: StreamSource, options: PutStreamOptions): Promise<void>;
  /** The registry verifies the hash at the end of the stream. */
  getStream?(hash: string): Promise<ReadableStream<Uint8Array>>;
  /** Opens the blob from `range.offset` (at most `range.length` bytes when given) as the server allows.
   * Resolves `start`, where the stream actually begins (<= offset; 0 when the server sent the whole blob).
   * An offset at or past the end resolves an empty stream with start = offset; an absent blob throws not_found.
   * The registry skips and trims, and does not verify. */
  getRange?(hash: string, range: ByteRange): Promise<RangeRead>;
  list?(): AsyncIterable<string>;
  listEntries?(): AsyncIterable<StoreEntry>;
  removeIf?(hash: string, condition: RemoveCondition): Promise<RemoveResult>;
  remove?(hash: string): Promise<boolean>;
  share?(hash: string, options: ShareOptions): Promise<SharedLink>;
  /** The longest link, in seconds, the backend can sign. */
  shareMaxExpiresInS?: number;
}

export interface CredentialRequest {
  scheme: string;
  uri: string;
  accepts: CredentialKind[];
  operations: StoreOperation[];
}
export type CredentialAnswer =
  | {
      kind: "profile";
      profile: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "identity";
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "bearer";
      token: string;
      identity?: string;
      expiresAt?: Date;
      operations?: StoreOperation[];
    }
  | {
      kind: "basic";
      username: string;
      password: string;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "key";
      id: string;
      secret: string;
      sessionToken?: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "accountKey";
      accountKey: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "serviceAccount";
      projectId: string;
      clientEmail: string;
      privateKey: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    }
  | {
      kind: "sas";
      token: string;
      expiresAt?: Date;
      identity?: string;
      operations?: StoreOperation[];
    };

export interface CredentialSource {
  readonly name: string;
  /** undefined: nothing for this request, the next source is asked. Throw a StoreError to stop. */
  resolve(request: CredentialRequest): Promise<CredentialAnswer | undefined>;
}

export interface AdapterContext {
  /** Asks the credential sources in registration order; the first answer wins. */
  credential(
    request: Omit<CredentialRequest, "scheme" | "uri">,
  ): Promise<CredentialAnswer | undefined>;
  fetch: typeof fetch;
}

export interface StoreAdapter {
  readonly scheme: string;
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

export interface StoreRegistryOptions {
  builtIns?: boolean;
  fetch?: typeof fetch;
}

export interface OpenBlobStoreOptions {
  adapters?: StoreAdapter[];
  credentialSources?: CredentialSource[];
  fetch?: typeof fetch;
}

const HASH = /^[0-9a-f]{64}$/;

function checkHash(hash: unknown): string {
  if (typeof hash !== "string" || !HASH.test(hash)) {
    throw new StoreError("invalid_input", "A hash is 64 lowercase hex characters (sha256)", {
      details: { hash },
    });
  }
  return hash;
}

function wrapBackend(error: unknown): StoreError {
  if (isStoreError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new StoreError("unavailable", `The store failed: ${message}`, { cause: error });
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw wrapBackend(error);
  }
}

const publicUri = (uri: URL): string => {
  const copy = new URL(uri.href);
  copy.username = "";
  copy.password = "";
  return copy.href;
};

export const bytesStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });

export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    length += value.length;
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Reads a stream to its end, so a verified stream still reports bytes that differ. */
export async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  while (!(await reader.read()).done) {}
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

/** The blob was read, and its bytes could not be written to the path the caller gave. */
function targetFailure(error: unknown, hash: string, path: string): StoreError {
  if (isStoreError(error)) return error;
  const code = (error as NodeJS.ErrnoException).code;
  return new StoreError(
    PATH_CODES.includes(code ?? "") ? "invalid_input" : "unavailable",
    "The file cannot be written",
    { details: { operation: "getFile", hash, path, code }, cause: error },
  );
}

/** Drops the first `skip` bytes, stops after `length` more (then cancels the source), and wraps read errors. */
function sliceStream(
  source: ReadableStream<Uint8Array>,
  skip: number,
  length?: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let toSkip = skip;
  let left = length;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (left === 0) {
          await reader.cancel().catch(() => {});
          controller.close();
          return;
        }
        let result: Awaited<ReturnType<typeof reader.read>>;
        try {
          result = await reader.read();
        } catch (error) {
          controller.error(wrapBackend(error));
          return;
        }
        if (result.done) {
          controller.close();
          return;
        }
        let chunk = result.value;
        if (toSkip > 0) {
          if (chunk.length <= toSkip) {
            toSkip -= chunk.length;
            continue;
          }
          chunk = chunk.subarray(toSkip);
          toSkip = 0;
        }
        if (left !== undefined) {
          if (chunk.length > left) chunk = chunk.subarray(0, left);
          left -= chunk.length;
        }
        controller.enqueue(chunk);
        return;
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function checkedStart(start: unknown, offset: number): number {
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0 || start > offset) {
    throw new StoreError(
      "unavailable",
      "The store began a range read at an offset it was not asked for",
      {
        details: { operation: "getRange", start, offset },
      },
    );
  }
  return start;
}

/** How many resumes in a row may bring no new byte before getFile gives up; a resume that adds bytes resets the count. */
const RESUMES = 3;

/** Passes the chunks through while hashing, holding back the last one until the end checks out. */
function verified(
  source: ReadableStream<Uint8Array>,
  hash: string,
  size?: number,
  failure: (error: unknown) => StoreError = wrapBackend,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const digest = createHash("sha256");
  let count = 0;
  let held: Uint8Array | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        let result: Awaited<ReturnType<typeof reader.read>>;
        try {
          result = await reader.read();
        } catch (error) {
          controller.error(failure(error));
          return;
        }
        if (result.done) {
          const actual = digest.digest("hex");
          if (actual !== hash || (size !== undefined && count !== size)) {
            controller.error(
              new StoreError("hash_mismatch", "The bytes do not match the hash or size", {
                details: { hash, actual, size, actualSize: count },
              }),
            );
            return;
          }
          if (held) controller.enqueue(held);
          controller.close();
          return;
        }
        digest.update(result.value);
        count += result.value.length;
        const previous = held;
        held = result.value;
        if (previous) {
          controller.enqueue(previous);
          return;
        }
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

async function hashFile(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Uint8Array);
  return digest.digest("hex");
}

// A function, not a constant: the adapter modules import this one.
const builtInAdapters = (): StoreAdapter[] => [
  azAdapter,
  fileAdapter,
  gsAdapter,
  httpsAdapter,
  s3Adapter,
];

type Learned = Partial<Record<StoreOperation, OperationReport>>;

function wrapBackendAsStore(uri: URL, backend: StoreBackend, learned: Learned = {}): BlobStore {
  const scheme = uri.protocol.slice(0, -1);
  const shown = publicUri(uri);

  async function learn<T>(operation: StoreOperation, run: () => Promise<T>): Promise<T> {
    try {
      const result = await run();
      learned[operation] = { state: "allowed", learnedBy: "probe" };
      return result;
    } catch (error) {
      if (error instanceof StoreError && error.kind === "forbidden") {
        learned[operation] = { state: "denied", learnedBy: "probe" };
      }
      throw error;
    }
  }

  function requireWrite(): void {
    if (backend.put === undefined && backend.putStream === undefined) {
      throw new StoreError("unsupported", `The ${scheme} store does not accept writes`, {
        details: { operation: "put" },
      });
    }
  }

  async function send(hash: string, source: StreamSource, size: number): Promise<void> {
    const options = { size };
    if (backend.putStream) {
      const putStream = backend.putStream;
      await learn("put", () => guarded(() => putStream.call(backend, hash, source, options)));
      return;
    }
    const put = backend.put;
    if (!put) return;
    await learn("put", () => guarded(async () => put.call(backend, hash, await collect(source()))));
  }

  const store: BlobStore = {
    uri: shown,
    async describe() {
      const reported = await guarded(() => backend.describe());
      const implemented: Record<StoreOperation, boolean> = {
        put: backend.put !== undefined || backend.putStream !== undefined,
        get: true,
        has: true,
        list: backend.list !== undefined || backend.listEntries !== undefined,
        remove: backend.remove !== undefined || backend.removeIf !== undefined,
        share: backend.share !== undefined,
      };
      const operations = {} as Record<StoreOperation, OperationReport>;
      for (const op of STORE_OPERATIONS) {
        const seen = learned[op];
        const said = reported.operations?.[op];
        // What a call or credential answer showed outweighs the adapter's own report.
        operations[op] = !implemented[op]
          ? { state: "unsupported", learnedBy: "adapter" }
          : (seen ?? said ?? { state: "unknown", learnedBy: "adapter" });
        if (op === "share" && implemented[op] && backend.shareMaxExpiresInS !== undefined) {
          operations[op] = { ...operations[op], maxExpiresInS: backend.shareMaxExpiresInS };
        }
      }
      return {
        uri: shown,
        scheme,
        identity: reported.identity,
        auth: reported.auth,
        ...(reported.expiresAt === undefined ? {} : { expiresAt: reported.expiresAt }),
        operations,
        ...(reported.versioning === undefined ? {} : { versioning: reported.versioning }),
      };
    },
    async put(bytes) {
      requireWrite();
      if (!(bytes instanceof Uint8Array)) {
        throw new StoreError("invalid_input", "put takes a Uint8Array", {
          details: { operation: "put" },
        });
      }
      const hash = sha256(bytes);
      if (backend.put) {
        const put = backend.put;
        await learn("put", () => guarded(() => put.call(backend, hash, bytes)));
      } else {
        await send(hash, () => bytesStream(bytes), bytes.length);
      }
      return hash;
    },
    async putStream(hash, stream, options) {
      checkHash(hash);
      const size = options?.size;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
        throw new StoreError("invalid_input", "putStream takes a size, a non-negative integer", {
          details: { operation: "putStream", size },
        });
      }
      if (!(stream instanceof ReadableStream)) {
        throw new StoreError("invalid_input", "putStream takes a ReadableStream", {
          details: { operation: "putStream" },
        });
      }
      requireWrite();
      let used = false;
      await send(
        hash,
        () => {
          if (used) {
            throw new StoreError("unavailable", "The stream cannot be read again", {
              details: { operation: "putStream", hash },
            });
          }
          used = true;
          return verified(stream, hash, size, (error) =>
            sourceFailure(error, { operation: "putStream", hash }),
          );
        },
        size,
      );
      return hash;
    },
    async getStream(hash) {
      checkHash(hash);
      const raw = await learn("get", () =>
        guarded(async () =>
          backend.getStream ? backend.getStream(hash) : bytesStream(await backend.get(hash)),
        ),
      );
      return verified(raw, hash);
    },
    async putFile(path) {
      requireWrite();
      let size: number;
      let hash: string;
      try {
        size = (await stat(path)).size;
        hash = await hashFile(path);
      } catch (error) {
        throw new StoreError("invalid_input", "The file cannot be read", {
          details: { operation: "putFile", path },
          cause: error,
        });
      }
      await send(
        hash,
        () =>
          verified(
            Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>,
            hash,
            size,
            (error) => sourceFailure(error, { operation: "putFile", hash, path }),
          ),
        size,
      );
      return hash;
    },
    async getFile(hash, path) {
      checkHash(hash);
      if (typeof path !== "string" || path === "") {
        throw new StoreError("invalid_input", "getFile takes a path", {
          details: { operation: "getFile", path },
        });
      }
      const raw = await learn("get", () =>
        guarded(async () =>
          backend.getStream ? backend.getStream(hash) : bytesStream(await backend.get(hash)),
        ),
      );
      const resume = backend.getRange;
      let reader = raw.getReader();
      const temp = join(dirname(path), `.${randomUUID()}.tmp`);
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(temp, "wx");
        const digest = createHash("sha256");
        let count = 0;
        let idle = 0;
        let resumed = false;
        let before = 0;
        for (;;) {
          let result: Awaited<ReturnType<typeof reader.read>>;
          try {
            result = await reader.read();
          } catch (error) {
            const failure = wrapBackend(error);
            if (resumed && count === before) idle++;
            else idle = 0;
            if (!resume || failure.kind !== "unavailable" || idle >= RESUMES) {
              throw failure;
            }
            resumed = true;
            before = count;
            try {
              const read = await learn("get", () =>
                guarded(() => resume.call(backend, hash, { offset: count })),
              );
              reader = sliceStream(
                read.stream,
                count - checkedStart(read.start, count),
              ).getReader();
            } catch (openError) {
              reader = new ReadableStream<Uint8Array>({
                pull: (controller) => controller.error(openError),
              }).getReader();
            }
            continue;
          }
          if (result.done) break;
          digest.update(result.value);
          count += result.value.length;
          let written = 0;
          while (written < result.value.length) {
            written += (await handle.write(result.value, written)).bytesWritten;
          }
        }
        const actual = digest.digest("hex");
        if (actual !== hash) {
          throw new StoreError("hash_mismatch", "The bytes do not match the hash or size", {
            details: { hash, actual, actualSize: count },
          });
        }
        await handle.close();
        handle = undefined;
        await rename(temp, path);
      } catch (error) {
        await reader.cancel().catch(() => {});
        await handle?.close().catch(() => {});
        await rm(temp, { force: true }).catch(() => {});
        throw targetFailure(error, hash, path);
      }
    },
    async get(hash) {
      checkHash(hash);
      const bytes = await learn("get", () => guarded(() => backend.get(hash)));
      const actual = sha256(bytes);
      if (actual !== hash) {
        throw new StoreError("hash_mismatch", "The bytes read do not match the requested hash", {
          details: { hash, actual },
        });
      }
      return bytes;
    },
    async has(hash) {
      checkHash(hash);
      return learn("has", () => guarded(() => backend.has(hash)));
    },
    async stat(hash) {
      checkHash(hash);
      if (!backend.stat) {
        const reader = (await store.getStream(hash)).getReader();
        let size = 0;
        for (let next = await reader.read(); !next.done; next = await reader.read())
          size += next.value.byteLength;
        return { size };
      }
      const reported = await learn("has", () => guarded(() => backend.stat!.call(backend, hash)));
      const { size, modifiedAt } = reported ?? ({} as Partial<BlobStat>);
      if (
        !Number.isSafeInteger(size) ||
        (size as number) < 0 ||
        (modifiedAt !== undefined && !Number.isFinite(modifiedAt))
      ) {
        throw new StoreError("unavailable", "The store reported an invalid size or write time", {
          details: { operation: "stat", hash, size, modifiedAt },
        });
      }
      return modifiedAt === undefined
        ? { size: size as number }
        : { size: size as number, modifiedAt };
    },
  };

  const { getRange } = backend;
  if (getRange) {
    store.getRangeUnverified = async (hash, range) => {
      checkHash(hash);
      const offset = (range as ByteRange | undefined)?.offset;
      const length = (range as ByteRange | undefined)?.length;
      if (
        typeof range !== "object" ||
        range === null ||
        typeof offset !== "number" ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        (length !== undefined && (!Number.isSafeInteger(length) || (length as number) < 1))
      ) {
        throw new StoreError(
          "invalid_input",
          "getRangeUnverified takes a range with a non-negative integer offset and, optionally, a positive integer length",
          { details: { operation: "getRange", range } },
        );
      }
      const read = await learn("get", () =>
        guarded(() => getRange.call(backend, hash, { offset, length })),
      );
      return sliceStream(read.stream, offset - checkedStart(read.start, offset), length);
    };
  }

  const { list, listEntries, remove, removeIf, share } = backend;
  function wrapList<T>(iterate: () => AsyncIterable<T>) {
    return async function* () {
      let first = true;
      try {
        for await (const entry of iterate.call(backend)) {
          if (first) learned.list = { state: "allowed", learnedBy: "probe" };
          first = false;
          yield entry;
        }
        learned.list = { state: "allowed", learnedBy: "probe" };
      } catch (error) {
        const wrapped = wrapBackend(error);
        if (wrapped instanceof StoreError && wrapped.kind === "forbidden") {
          learned.list = { state: "denied", learnedBy: "probe" };
        }
        throw wrapped;
      }
    };
  }
  if (list) store.list = wrapList(list);
  if (listEntries) store.listEntries = wrapList(listEntries);
  if (removeIf) {
    store.removeIf = async (hash, condition) => {
      checkHash(hash);
      const guard = checkedCondition(condition);
      try {
        const result = await guarded(() => removeIf.call(backend, hash, guard));
        // A kept result may have required only read access.
        if (result.status === "removed") learned.remove = { state: "allowed", learnedBy: "probe" };
        return result;
      } catch (error) {
        if (error instanceof StoreError && error.kind === "forbidden") {
          const operation = error.details.operation === "list" ? "list" : "remove";
          learned[operation] = { state: "denied", learnedBy: "probe" };
        }
        throw error;
      }
    };
  }
  if (remove) {
    store.remove = async (hash) => {
      checkHash(hash);
      return learn("remove", () => guarded(() => remove.call(backend, hash)));
    };
  }
  if (share) {
    store.share = async (hash, options) => {
      checkHash(hash);
      const expiresInS = options?.expiresInS;
      if (typeof expiresInS !== "number" || !Number.isSafeInteger(expiresInS) || expiresInS < 1) {
        throw new StoreError("invalid_input", "share takes expiresInS, a positive integer", {
          details: { operation: "share", expiresInS },
        });
      }
      const max = backend.shareMaxExpiresInS;
      if (max !== undefined && expiresInS > max) {
        throw new StoreError(
          "invalid_input",
          `share cannot sign a link longer than ${max} seconds`,
          {
            details: { operation: "share", expiresInS, maxExpiresInS: max },
          },
        );
      }
      return learn("share", () => guarded(() => share.call(backend, hash, options)));
    };
  }
  return store;
}

/** Opens stores by URI through registered adapters; credential sources are asked in registration order. */
export class StoreRegistry {
  readonly #adapters = new Map<string, StoreAdapter>();
  readonly #sources: CredentialSource[] = [];
  readonly #fetch: typeof fetch;

  constructor(options: StoreRegistryOptions = {}) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    if (options.builtIns ?? true) {
      for (const adapter of builtInAdapters()) this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: StoreAdapter): this {
    this.#adapters.set(adapter.scheme.toLowerCase(), adapter);
    return this;
  }

  registerCredentialSource(source: CredentialSource): this {
    this.#sources.push(source);
    return this;
  }

  schemes(): string[] {
    return [...this.#adapters.keys()].sort();
  }

  async open(uri: string): Promise<BlobStore> {
    let url: URL;
    try {
      url = new URL(uri);
    } catch (cause) {
      throw new StoreError("invalid_input", "The store URI cannot be parsed", {
        details: { uri: publicUriText(uri) },
        cause,
      });
    }
    const scheme = url.protocol.slice(0, -1).toLowerCase();
    const adapter = this.#adapters.get(scheme);
    if (!adapter) {
      const schemes = this.schemes();
      throw new StoreError(
        "unknown_scheme",
        `No store adapter serves "${scheme}"; available schemes: ${schemes.join(", ") || "none"}`,
        { details: { scheme, schemes } },
      );
    }
    const shown = publicUri(url);
    const learned: Learned = {};
    const context: AdapterContext = {
      credential: async (request) => {
        const answer = await this.#credential({ ...request, scheme, uri: shown });
        if (answer?.operations) {
          const listed = new Set(answer.operations);
          for (const op of request.operations) {
            learned[op] = { state: listed.has(op) ? "allowed" : "denied", learnedBy: "credential" };
          }
        }
        return answer;
      },
      fetch: this.#fetch,
    };
    let backend: StoreBackend;
    try {
      backend = await adapter.open(url, context);
    } catch (error) {
      throw wrapBackend(error);
    }
    return wrapBackendAsStore(url, backend, learned);
  }

  async #credential(request: CredentialRequest): Promise<CredentialAnswer | undefined> {
    for (const source of this.#sources) {
      let answer: CredentialAnswer | undefined;
      try {
        answer = await source.resolve(request);
      } catch (error) {
        if (isStoreError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new StoreError(
          "credential_failed",
          `Credential source "${source.name}" failed: ${message}`,
          { details: { source: source.name }, cause: error },
        );
      }
      if (answer === undefined) continue;
      if (!request.accepts.includes(answer.kind)) {
        throw new StoreError(
          "credential_failed",
          `Credential source "${source.name}" answered with a ${answer.kind} credential; accepted: ${request.accepts.join(", ")}`,
          { details: { source: source.name, kind: answer.kind, accepts: request.accepts } },
        );
      }
      return answer;
    }
    return undefined;
  }
}

function publicUriText(text: string): string {
  return text.replace(/\/\/[^/@\s]*@/, "//");
}

/** Opens a store by URI with the built-in adapters plus the ones given; needs no server. */
export function openBlobStore(uri: string, options: OpenBlobStoreOptions = {}): Promise<BlobStore> {
  const registry = new StoreRegistry(options.fetch ? { fetch: options.fetch } : {});
  for (const adapter of options.adapters ?? []) registry.registerAdapter(adapter);
  for (const source of options.credentialSources ?? []) registry.registerCredentialSource(source);
  return registry.open(uri);
}
