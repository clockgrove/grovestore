import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { httpsAdapter } from "./blob-store-https.ts";
import { HEAD_BYTES } from "./blob-store-sniff.ts";
import { meterOf, observeStore } from "./blob-store-observe.ts";
import { memoryAdapter } from "./blob-store-memory.ts";
import { s3Adapter } from "./blob-store-s3.ts";
import { sha256Hex as sha256 } from "./sha256.ts";
import { StoreError, isStoreError } from "./blob-store-error.ts";
import type { StoreErrorKind } from "./blob-store-error.ts";
export { STORE_ERROR_KINDS, StoreError, isStoreError } from "./blob-store-error.ts";
export type { StoreErrorKind } from "./blob-store-error.ts";

export const STORE_OPERATIONS = ["put", "get", "has", "list", "remove", "share", "upload"] as const;
export type StoreOperation = (typeof STORE_OPERATIONS)[number];

export type OperationState = "allowed" | "denied" | "unsupported" | "unknown";
export type LearnedBy = "adapter" | "probe" | "credential";
/** Options of `list` and `listEntries`. */
export interface ListOptions extends CallOptions {
  /** A hash to continue after: only later hashes are yielded, in ascending order. Needs a store whose `describe()` reports `operations.list.resumes`. */
  after?: string;
}
export interface OperationReport {
  state: OperationState;
  learnedBy: LearnedBy;
  /** Only on `share` and `upload`: the longest link, in seconds, the store can sign. */
  maxExpiresInS?: number;
  /** Only on `list`: true when list and listEntries take `after`. Only on `put`: true when putFile resumes uploads from a token. */
  resumes?: boolean;
  /** Only on `put` with resumes: whether abandonUpload removes stored parts. */
  removesParts?: boolean;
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
  /** True on a store from readonly(). */
  readonly?: boolean;
}

/** Taken last by every store method; aborting `signal` rejects the call with its reason. */
export interface CallOptions {
  signal?: AbortSignal;
}

/** How far a transfer has got. `total` is present where the size is known; `skipped` marks a put the store did not need because it already held the blob. */
export interface TransferProgress {
  bytes: number;
  total?: number;
  skipped?: true;
}

/** Called with the bytes moved so far; never receives a smaller count than an earlier call. An error it throws is ignored. */
export type ProgressCallback = (progress: TransferProgress) => void;

/** Options of a read that can report progress. */
export interface ReadOptions extends CallOptions {
  /** Called at most every 100 ms, plus a final call when the transfer succeeds; see the reference. */
  onProgress?: ProgressCallback;
}

/** How long, in milliseconds, a request may send and receive no bytes before it fails when no `idleTimeoutMs` is given. */
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

/** Whether a browser shows the file in the page or saves it. */
export type ShareDisposition = "inline" | "attachment";

export interface ShareOptions extends CallOptions {
  /** How long the link should last, in seconds: a positive safe integer. */
  expiresInS: number;
  /** The Content-Type the link answers with, e.g. `image/png`. */
  contentType?: string;
  /** The name a browser shows or saves the file under, sent in Content-Disposition. */
  fileName?: string;
  /** Whether the link shows the file inline or saves it as an attachment; `attachment` when only `fileName` is given. */
  disposition?: ShareDisposition;
}

export interface BackendShareOptions extends ShareOptions {
  /** The Content-Disposition value the store built from disposition and fileName; present only when either was given. */
  contentDisposition?: string;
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

export interface UploadLinkOptions extends CallOptions {
  /** The blob's exact length in bytes: a non-negative safe integer. */
  size: number;
  /** How long the link should last, in seconds: a positive safe integer. */
  expiresInS: number;
}

/** A time-limited link a browser or any HTTP client can upload one blob through, without the bytes passing the app. */
export interface UploadLink {
  url: string;
  /** Always "PUT". */
  method: "PUT";
  /** Send exactly these headers with the body; the body's own Content-Length must equal `size`. */
  headers: Record<string, string>;
  expiresAt: Date;
  expiresInS: number;
  limitedBy?: "credential";
}

export interface PutOptions extends CallOptions {
  /** When the store already holds the blob, make its write time current so a sweep with removeIf({ notWrittenAfter }) keeps it; off by default (on a versioned bucket it adds a version). */
  refresh?: boolean;
  /** Called at most every 100 ms, plus a final call when the transfer succeeds; see the reference. */
  onProgress?: ProgressCallback;
}

export interface PutStreamOptions extends PutOptions {
  /** The exact number of bytes the stream carries. */
  size: number;
}

/** Opens the body from its start; an adapter calls it again to restart a write. */
export type StreamSource = () => ReadableStream<Uint8Array>;

const singleUse = new WeakSet<StreamSource>();

/** Internal: a direct putStream body has no second reader. */
export function isSingleUse(source: StreamSource): boolean {
  return singleUse.has(source);
}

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

// Only file sweeps see removal markers. Keep this flag off the public store API.
export const removalMarker = Symbol("removalMarker");
export function markerSweep<T extends CallOptions>(options: T) {
  return { ...options, [removalMarker]: true };
}
export function includesRemovalMarkers(options?: CallOptions) {
  return options !== undefined && removalMarker in options;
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

/** Whether a put asks for a refresh: only `refresh: true` does, and any other value is ignored, as before. */
export function wantsRefresh(options: PutOptions | undefined): boolean {
  return options?.refresh === true;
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

/** Ask for the tail when an adapter cannot safely compute the end. */
export function backendRange({ offset, length }: ByteRange): ByteRange {
  return length !== undefined && length > Number.MAX_SAFE_INTEGER - offset
    ? { offset }
    : { offset, length };
}

/** What a backend's getRange resolves: the stream and the offset it actually begins at (0 when the server ignored the range). */
export interface RangeRead {
  stream: ReadableStream<Uint8Array>;
  start: number;
}

/** What put takes: text, bytes, a Blob or File, or a web stream of unknown size. */
export type PutSource = string | Uint8Array | ArrayBuffer | Blob | ReadableStream<Uint8Array>;

/** Options of put for any source. */
export interface PutSourceOptions extends PutOptions {
  /** The most bytes the source may carry; a longer one fails invalid_input as soon as it passes the cap and nothing is stored. */
  maxSize?: number;
  /** For a stream, the folder its bytes wait in until their hash is known; default os.tmpdir(). Where there is no file system put refuses a stream with unsupported. */
  tempDir?: string;
}

/** A blob of one store, named by its hash; making one sends no request. Every read is checked against the hash. */
export interface BlobHandle {
  /** The hash that names the blob. */
  readonly hash: string;
  /** The whole blob as bytes; honours maxGetBytes like `store.get`. */
  bytes(options?: CallOptions): Promise<Uint8Array>;
  /** The whole blob decoded as UTF-8, after the hash check. Bytes that are not UTF-8 fail invalid_input with `details.reason` "not_utf8". */
  text(options?: CallOptions): Promise<string>;
  /** The whole blob parsed as JSON, after the hash check. Text that is not JSON fails invalid_input with `details.reason` "not_json"; bytes that are not UTF-8 fail with "not_utf8". */
  json<T = unknown>(options?: CallOptions): Promise<T>;
  /** The whole blob as a Blob, after the hash check. */
  blob(options?: CallOptions): Promise<Blob>;
  /** The blob as a stream that errors hash_mismatch at its end when the bytes differ from the hash. */
  stream(options?: ReadOptions): Promise<ReadableStream<Uint8Array>>;
  /** Writes the blob to a file, as `store.getFile` does. */
  file(path: string, options?: ReadOptions): Promise<void>;
  /** The blob's size and write time where the store keeps it; an absent blob fails not_found. */
  stat(options?: CallOptions): Promise<BlobStat>;
  /** Whether the blob is in the store. */
  exists(options?: CallOptions): Promise<boolean>;
  /** Present only when the store has share. */
  share?(options: ShareOptions): Promise<SharedLink>;
  /** Present only when the store has remove. */
  remove?(options?: CallOptions): Promise<boolean>;
}

/** A handle of a read-only store: no share or remove. */
export type ReadonlyBlobHandle = Omit<BlobHandle, "share" | "remove">;

/** A store that only reads: it has no put, putStream, putFile, remove, removeIf, share or uploadLink. */
export interface ReadonlyBlobStore
  extends Pick<
    BlobStore,
    | "uri"
    | "describe"
    | "get"
    | "has"
    | "stat"
    | "getStream"
    | "getRangeUnverified"
    | "getFile"
    | "list"
    | "listEntries"
  > {
  blob(hash: string): ReadonlyBlobHandle;
  readonly(): ReadonlyBlobStore;
}

/** Options of putFile. */
export interface PutFileOptions extends PutOptions {
  /** Makes the upload resumable (needs describe().operations.put.resumes): called once with the upload's token, a small JSON string with no credential in it, before any part is sent. A resumable call that is aborted or fails keeps the parts it stored. A callback that throws or rejects is ignored. */
  onResumeToken?: (token: string) => void;
  /** A token from onResumeToken: continues that upload of the same file. Parts already stored are checked against the file and only missing ones are sent. */
  resume?: string;
  /** Bytes per part of a new resumable upload, a positive safe integer; the store raises it to its smallest part and to fit its most parts. Default 8 MiB. */
  partSize?: number;
}

/** A part of a resumable upload as the store holds it; numbers start at 1. Checksums are lowercase hex. */
export interface StoredPart {
  number: number;
  size: number;
  sha256?: string;
  md5?: string;
}

/** A part to store: its bytes, already checked against the file, and their digests in lowercase hex. */
export interface OutgoingPart {
  number: number;
  bytes: Uint8Array;
  sha256: string;
  md5: string;
}

/** A backend's resumable uploads: parts that outlive the call, joined under the hash only at the end. */
export interface PartUpload {
  /** The smallest part but the last. */
  minPartBytes: number;
  maxPartBytes: number;
  maxParts: number;
  /** False where abandon cannot remove stored parts (the store drops them on its own schedule). */
  removesParts: boolean;
  /** Begins an upload of `size` bytes for `hash`; resolves its id, which must carry no credential. */
  begin(hash: string, size: number, options?: CallOptions): Promise<string>;
  /** The parts held for the upload, in any order; throws not_found when the store knows the upload is gone. A store that cannot tell returns none, and every part is sent again. */
  listParts(hash: string, id: string, options?: CallOptions): Promise<StoredPart[]>;
  /** Stores one part, replacing any part of that number. */
  sendPart(hash: string, id: string, part: OutgoingPart, options?: CallOptions): Promise<void>;
  /** Joins parts 1..n in order into the blob under hash, which becomes visible only now, and removes the parts where they are kept apart. `parts` lists every part with its local size and digests. Resolves "held" when the store already held the blob. */
  complete(
    hash: string,
    id: string,
    parts: StoredPart[],
    options?: PutOptions,
  ): Promise<void | "held">;
  /** Removes the upload's stored parts; resolves false where the store cannot. */
  abandon(hash: string, id: string, options?: CallOptions): Promise<boolean>;
}

/** What callers use. */
export interface BlobStore {
  /** A view of this store that only reads; see ReadonlyBlobStore. */
  readonly(): ReadonlyBlobStore;
  readonly uri: string;
  describe(options?: CallOptions): Promise<StoreDescription>;
  put(bytes: Uint8Array, options?: PutOptions): Promise<string>;
  /** Stores a string (as UTF-8), a Uint8Array, an ArrayBuffer, a Blob or File, or a web stream of unknown size, and resolves the hash of its bytes. A stream waits in a temporary file while it is hashed, so memory stays flat; one that breaks, passes `maxSize` or is aborted leaves nothing under a key, and the temporary file is removed in every outcome. */
  put(source: PutSource, options?: PutSourceOptions): Promise<string>;
  get(hash: string, options?: CallOptions): Promise<Uint8Array>;
  /** A handle on the blob with this hash; no request is made. A malformed hash throws invalid_input. */
  blob(hash: string): BlobHandle;
  has(hash: string, options?: CallOptions): Promise<boolean>;
  /** The blob's size and, where the store keeps it, its write time, read without the blob; an absent blob fails not_found. */
  stat(hash: string, options?: CallOptions): Promise<BlobStat>;
  /** Hashes while it sends; a stream that differs from `hash` or `size` fails hash_mismatch and leaves nothing under the key. */
  putStream(
    hash: string,
    stream: ReadableStream<Uint8Array>,
    options: PutStreamOptions,
  ): Promise<string>;
  /** The stream errors hash_mismatch at its end when the bytes differ from `hash`. */
  getStream(hash: string, options?: ReadOptions): Promise<ReadableStream<Uint8Array>>;
  /** Reads only the bytes of the range; they are NOT checked against the hash (only a whole read can be).
   * A range running past the end yields the bytes up to the end; an offset at or past the end (any range of an
   * empty blob) yields an empty stream; an absent blob fails not_found before a stream is returned; a server
   * that ignores ranges yields the same bytes, only more cross the network. Present only when the backend has getRange. */
  getRangeUnverified?(
    hash: string,
    range: ByteRange,
    options?: CallOptions,
  ): Promise<ReadableStream<Uint8Array>>;
  /** Reads the file, stores it and returns its hash. */
  putFile(path: string, options?: PutFileOptions): Promise<string>;
  /** Removes the stored parts of the upload a token names; resolves true when parts were removed and false when the store keeps them. Present only on a store whose `describe()` reports `operations.put.resumes`. */
  abandonUpload?(token: string, options?: CallOptions): Promise<boolean>;
  /** Writes a temporary file beside `path` and moves it into place only after a clean end. */
  getFile(hash: string, path: string, options?: ReadOptions): Promise<void>;
  list?(options?: ListOptions): AsyncIterable<string>;
  listEntries?(options?: ListOptions): AsyncIterable<StoreEntry>;
  removeIf?(hash: string, condition: RemoveCondition, options?: CallOptions): Promise<RemoveResult>;
  remove?(hash: string, options?: CallOptions): Promise<boolean>;
  share?(hash: string, options: ShareOptions): Promise<SharedLink>;
  /** Present only when the adapter offers it. The service, not this process, receives the bytes, so confirm them with a verified read before use. */
  uploadLink?(hash: string, options: UploadLinkOptions): Promise<UploadLink>;
}

/** One page of a record listing. */
export interface RecordPage {
  /** Keys that start with the prefix, ascending (UTF-16 code unit order = byte order for these keys), relative to `metadata/`. */
  keys: string[];
  /** Pass back as `cursor` for the next page; absent on the last page. */
  cursor?: string;
}
export interface RecordListOptions extends CallOptions {
  /** From the previous page. */
  cursor?: string;
  /** Only keys greater than this one; used with the first page only. */
  after?: string;
  /** At most this many keys on the page (the backend may return fewer); default and cap: the backend's own page, at most 1000. */
  limit?: number;
}
export function isFolderMarker(
  key: string,
  size: number | undefined,
  azureMetadata?: Record<string, string>,
): boolean {
  if (size === 0 && key.endsWith("/")) return true;
  return (
    azureMetadata !== undefined &&
    Object.entries(azureMetadata).some(
      ([name, value]) => name.toLowerCase() === "hdi_isfolder" && value.toLowerCase() === "true",
    )
  );
}

/** An object already in the store's bucket, container or root folder, outside the store's own keys. */
export interface Original {
  /** Its key from the root of the bucket, container or folder, `/`-separated. */
  key: string;
  size: number;
  identity: WriteIdentity;
}
export interface OriginalPage {
  items: Original[];
  /** Absent on the last page. */
  cursor?: string;
}
export interface OriginalListOptions extends CallOptions {
  cursor?: string;
}
/** An original opened for reading. */
export interface OriginalRead {
  stream: ReadableStream<Uint8Array>;
  /** The write identity of the bytes the stream carries. */
  identity: WriteIdentity;
  size: number;
  contentType?: string;
  metadata?: Record<string, string>;
}
/** A backend's view of the objects beside its own, for openFiles' importOriginals. It never changes or removes them. */
export interface OriginalStore {
  /** One page of the objects whose key starts with `prefix`, ascending by key, leaving out the store's own keys (blobs, records, parts, temporary files). */
  list(prefix: string, options?: OriginalListOptions): Promise<OriginalPage>;
  /** Opens the object's bytes; an absent one fails not_found. */
  read(key: string, options?: CallOptions): Promise<OriginalRead>;
  /** Copies the object to the blob under `hash` inside the store, without its bytes passing through this process, only while it still has `identity`; "changed" when it no longer has it or is gone, and then no entry may name it (a store that can only check after copying may leave the blob, which then has no entry). Writes the blob even when the store holds it. */
  copy(
    key: string,
    identity: WriteIdentity,
    hash: string,
    options?: CallOptions,
  ): Promise<"copied" | "changed">;
}
/** Small objects an adapter keeps under `metadata/`, beside `sha256/`, for openFiles. Keys are relative, `/`-separated, made of [a-z0-9._~@/-], no empty, `.` or `..` part. Every method is one request (one page for list). */
export interface RecordStore {
  /** The longest key, in UTF-8 bytes, the backend keeps under its own prefix; absent when it sets no limit. */
  maxKeyLength?: number;
  /** When set, `put` first writes a temporary sibling whose last part is this many bytes, so a key whose last part is shorter needs that much more room under `maxKeyLength`. */
  tempPartLength?: number;
  put(key: string, bytes: Uint8Array, options?: CallOptions): Promise<void>;
  /** undefined when the key is absent. */
  get(key: string, options?: CallOptions): Promise<Uint8Array | undefined>;
  list(prefix: string, options?: RecordListOptions): Promise<RecordPage>;
  /** Absent is not an error. */
  remove(key: string, options?: CallOptions): Promise<void>;
}

/** Internal hook for adapters that can refresh a held blob without streaming it back. */
export const REFRESH_HELD = Symbol("grovestore.refreshHeld");

/** What an adapter returns from open(); the registry wraps it into a BlobStore. */
export interface StoreBackend {
  describe(options?: CallOptions): Promise<{
    identity: string;
    auth: AuthKind;
    expiresAt?: Date;
    operations?: Partial<Record<StoreOperation, OperationReport>>;
    versioning?: Versioning;
  }>;
  get(hash: string, options?: CallOptions): Promise<Uint8Array>;
  has(hash: string, options?: CallOptions): Promise<boolean>;
  /** Resolves "held" when the store already held the blob and this call sent and wrote none of its bytes (a write
   * time refreshed in place still counts as held; a call that wrote the bytes again does not). An adapter that
   * resolves nothing reports a plain transfer to `onProgress`. */
  put?(hash: string, bytes: Uint8Array, options?: PutOptions): Promise<void | "held">;
  /** Answers from metadata, never reads the blob; throws not_found for an absent blob.
   * A backend without it gets stat from the registry, which reads the blob. */
  stat?(hash: string, options?: CallOptions): Promise<BlobStat>;
  /** The streams `source` returns are already verified by the registry: they error (hash_mismatch) at their end,
   * holding back their last chunk until the hash and size check out, so a write that ends cleanly is the right bytes.
   * The backend must make nothing visible under the key unless the stream ended cleanly. */
  putStream?(hash: string, source: StreamSource, options: PutStreamOptions): Promise<void | "held">;
  /** The registry verifies the hash at the end of the stream. */
  getStream?(
    hash: string,
    options?: CallOptions & {
      /** Set by a limited `get`: a backend that learns the size up front may fail `unsupported` instead of streaming. */
      maxBytes?: number;
    },
  ): Promise<ReadableStream<Uint8Array>>;
  /** Opens the blob from `range.offset` (at most `range.length` bytes when given) as the server allows.
   * Resolves `start`, where the stream actually begins (<= offset; 0 when the server sent the whole blob).
   * An offset at or past the end resolves an empty stream with start = offset; an absent blob throws not_found.
   * The registry skips and trims, and does not verify. */
  getRange?(hash: string, range: ByteRange, options?: CallOptions): Promise<RangeRead>;
  list?(options?: ListOptions): AsyncIterable<string>;
  listEntries?(options?: ListOptions): AsyncIterable<StoreEntry>;
  removeIf?(hash: string, condition: RemoveCondition, options?: CallOptions): Promise<RemoveResult>;
  remove?(hash: string, options?: CallOptions): Promise<boolean>;
  share?(hash: string, options: BackendShareOptions): Promise<SharedLink>;
  /** The longest link, in seconds, the backend can sign. */
  shareMaxExpiresInS?: number;
  uploadLink?(hash: string, options: UploadLinkOptions): Promise<UploadLink>;
  /** The longest upload link, in seconds, the backend can sign. */
  uploadMaxExpiresInS?: number;
  /** Set when list and listEntries honour `after` and yield hashes in ascending order. */
  resumesList?: boolean;
  /** Resumable uploads; without it putFile refuses onResumeToken and resume with unsupported. */
  parts?: PartUpload;
  /** Make the write time current, returning false if the blob vanished. */
  [REFRESH_HELD]?(hash: string, size: number, signal?: AbortSignal): Promise<boolean>;
  /** Read the identity removeIf compares, or undefined for a missing blob. Used by immediate named-file erasure. */
  writeIdentity?(hash: string, options?: CallOptions): Promise<WriteIdentity | undefined>;
  /** Present when the adapter can keep records; openFiles needs it. */
  records?: RecordStore;
  /** Present when the adapter can read and copy objects beside its own; openFiles' importOriginals needs it. */
  originals?: OriginalStore;
  /** Set when share signs contentType and contentDisposition into its links; without it the store refuses those options with unsupported. */
  shareResponseHeaders?: boolean;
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
  /** The configured fetch fails a request that sends and receives no bytes for `idleTimeoutMs`. */
  fetch: typeof fetch;
  idleTimeoutMs?: number;
  /** The largest blob `get` reads into memory; unset means no limit. */
  maxGetBytes?: number;
}

export interface StoreAdapter {
  readonly scheme: string;
  open(uri: URL, context: AdapterContext): StoreBackend | Promise<StoreBackend>;
}

/** The store method a call came through. */
export type StoreCallOperation =
  | "describe"
  | "put"
  | "putStream"
  | "putFile"
  | "get"
  | "getStream"
  | "getRangeUnverified"
  | "getFile"
  | "has"
  | "stat"
  | "list"
  | "listEntries"
  | "remove"
  | "removeIf"
  | "share"
  | "abandonUpload"
  | "uploadLink";

/** Told when a call starts; `id` pairs it with its end. `hash` is the call's hash argument, when it has one. */
export interface StoreCallStart {
  readonly phase: "start";
  readonly id: number;
  readonly operation: StoreCallOperation;
  readonly scheme: string;
  readonly hash?: string;
}

/** Told when a call ends. `bytes` is what moved (0 for a failed call that is not a stream); a stream ends when it ends, fails or is cancelled, a listing when it completes, fails or is returned early. `errorKind` is set when a StoreError failed the call. */
export interface StoreCallEnd {
  readonly phase: "end";
  readonly id: number;
  readonly operation: StoreCallOperation;
  readonly scheme: string;
  readonly hash?: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly outcome: "ok" | "failed" | "cancelled";
  readonly errorKind?: StoreErrorKind;
}

export type StoreCallEvent = StoreCallStart | StoreCallEnd;

/** Called synchronously for each event; it never receives a URI, credential, error or bytes. What it throws or returns is ignored. */
export type StoreObserver = (event: StoreCallEvent) => void;

export interface StoreRegistryOptions {
  builtIns?: boolean;
  fetch?: typeof fetch;
  /** Milliseconds a request may send and receive no bytes; a positive finite number, default DEFAULT_IDLE_TIMEOUT_MS. */
  idleTimeoutMs?: number;
  /** The largest blob `get` reads into memory, a positive safe integer; default no limit. */
  maxGetBytes?: number;
  /** Told when each store call starts and ends; see StoreObserver. */
  observer?: StoreObserver;
}

export interface OpenBlobStoreOptions {
  adapters?: StoreAdapter[];
  credentialSources?: CredentialSource[];
  fetch?: typeof fetch;
  idleTimeoutMs?: number;
  maxGetBytes?: number;
  observer?: StoreObserver;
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

/** Internal: check the original source before wrapping it in another stream. */
export function checkUnreadStream(stream: ReadableStream<Uint8Array>, operation: string) {
  if (!(stream instanceof ReadableStream) || stream.locked || Readable.isDisturbed(stream)) {
    throw new StoreError("invalid_input", `${operation} takes an unread, unlocked ReadableStream`, {
      details: { operation },
    });
  }
}

/** Internal: validate before a content rule can redirect the stream to put. */
export function checkPutStream(
  hash: string,
  stream: ReadableStream<Uint8Array>,
  options: PutStreamOptions,
) {
  const signal = options?.signal;
  throwIfAborted(signal);
  checkHash(hash);
  const size = options?.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
    throw new StoreError("invalid_input", "putStream takes a size, a non-negative integer", {
      details: { operation: "putStream", size },
    });
  }
  checkUnreadStream(stream, "putStream");
  return { signal, size };
}

const HASH_ANY_CASE = /^[0-9a-f]{64}$/i;
const HEX_PREFIXED = /^sha256:([0-9a-f]{64})$/i;

/** Reads a sha256 hash as hex, `sha256:<hex>` or `sha256-<base64>` and returns 64 lowercase hex characters. */
export function parseHash(text: string): string {
  if (typeof text === "string") {
    if (HASH_ANY_CASE.test(text)) return text.toLowerCase();
    const prefixed = HEX_PREFIXED.exec(text);
    if (prefixed?.[1]) return prefixed[1].toLowerCase();
    if (/^sha256-/i.test(text)) {
      const encoded = text.slice(7);
      if (/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
        const binary = atob(encoded);
        if (binary.length === 32 && btoa(binary) === encoded) {
          let hex = "";
          for (let i = 0; i < 32; i++) hex += binary.charCodeAt(i).toString(16).padStart(2, "0");
          return hex;
        }
      }
    }
  }
  throw new StoreError(
    "invalid_input",
    "A hash is 64 hex characters, sha256:<64 hex characters> or sha256-<base64 of 32 bytes, padded>",
    { details: { hash: text } },
  );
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

const noop = () => {};

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}

/** Rejects with the signal's reason as soon as it aborts, and swallows what `run` settles with later. */
function raceAbort<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
  dispose?: (late: T) => void,
): Promise<T> {
  if (!signal) return run();
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let pending: Promise<T>;
    try {
      pending = run();
    } catch (error) {
      signal.removeEventListener("abort", onAbort);
      reject(signal.aborted ? signal.reason : error);
      return;
    }
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(signal.reason);
          dispose?.(value);
        } else resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.aborted ? signal.reason : error);
      },
    );
  });
}

/** How long an aborted write may still spend learning whether it committed and cleaning up; a built-in store bounds
 * its own post-abort requests by it, and the registry rejects a write that has not settled by then. */
export const ABORT_SETTLE_MS = 1000;

/** Waits for a write to settle: one the store committed anyway succeeds, any other failure of an aborted call is the
 * abort. After the abort the write gets ABORT_SETTLE_MS more (and a little slack) before the call rejects with the
 * reason, so a server that stopped answering cannot hold an aborted call open. */
async function settleWrite<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return run();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const late = new Promise<never>((_, reject) => {
    onAbort = () => {
      timer = setTimeout(() => reject(signal.reason), ABORT_SETTLE_MS + 250);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  late.catch(noop);
  const running = run();
  running.catch(noop);
  try {
    return await Promise.race([running, late]);
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function checkIdleTimeout(ms: unknown): number {
  if (ms === undefined) return DEFAULT_IDLE_TIMEOUT_MS;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
    throw new StoreError("invalid_input", "idleTimeoutMs is a positive finite number", {
      details: { idleTimeoutMs: ms },
    });
  }
  return ms;
}

function checkObserver(observer: unknown): StoreObserver | undefined {
  if (observer === undefined) return undefined;
  if (typeof observer !== "function") {
    throw new StoreError("invalid_input", "observer is a function", {
      details: { observer: typeof observer },
    });
  }
  return observer as StoreObserver;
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

/** Fails a request that sends and receives no bytes for `ms`; time the consumer spends not reading never counts. */
export function withIdleTimeout(base: typeof fetch, ms: number): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController();
    const linked: AbortSignal[] = [];
    for (const signal of [init?.signal, input instanceof Request ? input.signal : undefined]) {
      if (signal) linked.push(signal);
    }
    const forward = (event: Event) => controller.abort((event.target as AbortSignal).reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort(
          new StoreError("unavailable", `The store sent or took no bytes for ${ms} ms`, {
            details: { timeoutMs: ms },
          }),
        );
      }, ms);
    };
    const finish = () => {
      stop();
      for (const signal of linked) signal.removeEventListener("abort", forward);
    };
    for (const signal of linked) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener("abort", forward, { once: true });
    }

    let requestInit = init;
    const body = init?.body as unknown;
    if (body instanceof ReadableStream) {
      const reader = body.getReader();
      requestInit = {
        ...init,
        body: new ReadableStream<Uint8Array>({
          async pull(c) {
            arm();
            const result = await reader.read();
            arm();
            if (result.done) c.close();
            else c.enqueue(result.value);
          },
          cancel: (reason) => reader.cancel(reason),
        }),
      };
    } else if (
      body &&
      typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function"
    ) {
      const iterable = body as AsyncIterable<unknown>;
      requestInit = {
        ...init,
        body: (async function* () {
          const iterator = iterable[Symbol.asyncIterator]();
          try {
            for (;;) {
              arm();
              const result = await iterator.next();
              if (result.done) return;
              arm();
              yield result.value;
            }
          } finally {
            await iterator.return?.();
          }
        })(),
      } as RequestInit;
    }

    arm();
    let response: Response;
    try {
      response = await raceAbort(controller.signal, () =>
        base(input, { ...requestInit, signal: controller.signal }),
      );
    } catch (error) {
      finish();
      throw controller.signal.aborted ? controller.signal.reason : error;
    }
    stop();
    if (!response.body) {
      finish();
      return response;
    }
    const reader = response.body.getReader();
    const wrapped = new Response(
      new ReadableStream<Uint8Array>({
        async pull(c) {
          arm();
          let result: Awaited<ReturnType<typeof reader.read>>;
          try {
            result = await raceAbort(controller.signal, () => reader.read());
          } catch (error) {
            finish();
            cancelSource(reader, error);
            c.error(error);
            return;
          }
          stop();
          if (result.done) {
            finish();
            c.close();
          } else c.enqueue(result.value);
        },
        cancel(reason) {
          finish();
          return reader.cancel(reason);
        },
      }),
      { status: response.status, statusText: response.statusText, headers: response.headers },
    );
    Object.defineProperty(wrapped, "url", { value: response.url });
    Object.defineProperty(wrapped, "redirected", { value: response.redirected });
    return wrapped;
  };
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

export async function collect(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const drained = new WeakSet<ReadableStream<Uint8Array>>();

/** Reads a stream to its end, so a verified stream still reports bytes that differ. */
export async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  drained.add(stream);
  const reader = stream.getReader();
  while (!(await reader.read()).done) {}
}

/** A stream the caller gave broke: retrying the store cannot help. */
export function sourceFailure(error: unknown, details: Record<string, unknown>): StoreError {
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

export function tempFailure(error: unknown, tempDir: string): StoreError {
  if (isStoreError(error)) return error;
  const code = (error as NodeJS.ErrnoException).code;
  return new StoreError(
    PATH_CODES.includes(code ?? "") ? "invalid_input" : "unavailable",
    "The temporary file cannot be written",
    { details: { operation: "put", tempDir, code }, cause: error },
  );
}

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

const PROGRESS_INTERVAL_MS = 100;

interface Reporter {
  update(bytes: number): void;
  finish(bytes: number, total: number, skipped?: boolean): void;
}

/** Reports to `callback` at most every PROGRESS_INTERVAL_MS, never backwards, and stops after the callback fails. */
function progressReporter(
  callback: ProgressCallback | undefined,
  total?: number,
): Reporter | undefined {
  if (callback === undefined) return undefined;
  let alive = true;
  let high = -1;
  let last = 0;
  const call = (bytes: number, known: number | undefined, skipped?: boolean) => {
    if (!alive) return;
    const progress: TransferProgress = { bytes };
    if (known !== undefined) progress.total = known;
    if (skipped) progress.skipped = true;
    try {
      const result: unknown = callback(progress);
      if (result !== null && typeof result === "object" && "then" in result) {
        Promise.resolve(result).catch(() => {
          alive = false;
        });
      }
    } catch {
      alive = false;
    }
  };
  return {
    update(bytes) {
      // Only finish can report completion, once the write has succeeded.
      if (total !== undefined && bytes >= total) return;
      const now = Date.now();
      if (bytes <= high || (high >= 0 && now - last < PROGRESS_INTERVAL_MS)) return;
      high = bytes;
      last = now;
      call(bytes, total);
    },
    finish(bytes, known, skipped) {
      high = Math.max(high, bytes);
      call(bytes, known, skipped);
    },
  };
}

/** Passes the stream through unchanged, telling `onChunk` the bytes so far and `onDone` when it ends. */
function countingStream(
  source: ReadableStream<Uint8Array>,
  onChunk: (bytes: number) => void,
  onDone: (bytes: number) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let count = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (error) {
        controller.error(error);
        return;
      }
      if (result.done) {
        onDone(count);
        controller.close();
        return;
      }
      count += result.value.length;
      onChunk(count);
      controller.enqueue(result.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** A pending generator read can block cancellation forever. Never hold up abort or file cleanup. */
export function cancelSource(source: Pick<ReadableStream<Uint8Array>, "cancel">, reason?: unknown) {
  source.cancel(reason).catch(noop);
}

/** Keep the signal on the output stream so abort also discards an already queued chunk. */
function readStream(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  options: {
    chunk(bytes: Uint8Array): Uint8Array | undefined;
    finish?(): Uint8Array | undefined;
    complete?(): boolean;
    failure?: (error: unknown) => StoreError;
  },
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let release = noop;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (!signal) return;
      const onAbort = () => {
        release();
        controller.error(signal.reason);
        cancelSource(reader, signal.reason);
      };
      release = () => signal.removeEventListener("abort", onAbort);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      for (;;) {
        if (options.complete?.()) {
          release();
          controller.close();
          cancelSource(reader);
          return;
        }
        let result: Awaited<ReturnType<typeof reader.read>>;
        try {
          result = await reader.read();
        } catch (error) {
          release();
          if (!signal?.aborted) controller.error((options.failure ?? wrapBackend)(error));
          return;
        }
        if (signal?.aborted) return;
        if (result.done) {
          release();
          const last = options.finish?.();
          if (last) controller.enqueue(last);
          controller.close();
          return;
        }
        const chunk = options.chunk(result.value);
        if (chunk) {
          controller.enqueue(chunk);
          return;
        }
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
}

/** Drops the first `skip` bytes and stops after `length` more. */
function sliceStream(
  source: ReadableStream<Uint8Array>,
  skip: number,
  length?: number,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  let toSkip = skip;
  let left = length;
  return readStream(source, signal, {
    complete: () => left === 0,
    chunk(bytes) {
      if (toSkip > 0 && bytes.length <= toSkip) {
        toSkip -= bytes.length;
        return;
      }
      const chunk =
        toSkip === 0 && (left === undefined || left >= bytes.length)
          ? bytes
          : bytes.subarray(toSkip, left === undefined ? undefined : toSkip + left);
      toSkip = 0;
      if (left !== undefined) left -= chunk.length;
      return chunk;
    },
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

export function streamMismatch(hash: string, size?: number, actual?: string, actualSize?: number) {
  return new StoreError("hash_mismatch", "The bytes do not match the hash or size", {
    details: { hash, actual, ...(size === undefined ? {} : { size }), actualSize },
  });
}

export function checkStreamContent(
  hash: string,
  size: number | undefined,
  actual: string,
  actualSize: number,
) {
  if (actual !== hash || (size !== undefined && actualSize !== size))
    throw streamMismatch(hash, size, actual, actualSize);
}

/** Passes the chunks through while hashing, holding back the last one until the end checks out. */
export function verified(
  source: ReadableStream<Uint8Array>,
  hash: string,
  size?: number,
  failure: (error: unknown) => StoreError = wrapBackend,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const digest = createHash("sha256");
  let count = 0;
  let held: Uint8Array | undefined;
  return readStream(source, signal, {
    failure,
    chunk(bytes) {
      digest.update(bytes);
      count += bytes.length;
      const previous = held;
      held = bytes;
      return previous;
    },
    finish() {
      checkStreamContent(hash, size, digest.digest("hex"), count);
      return held;
    },
  });
}

/** One file being written by getFile: bytes go to a temp file beside the target, and commit renames it into place. */
export interface TargetFile {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  commit(): Promise<void>;
  discard(): Promise<void>;
}

/** Disk access for putFile and getFile; absent where the runtime has no file system. */
export interface LocalFiles {
  size(path: string): Promise<number>;
  hash(path: string, signal?: AbortSignal): Promise<string>;
  read(path: string): ReadableStream<Uint8Array>;
  create(path: string): Promise<TargetFile>;
  /** The folder a temporary file goes in: `requested`, else the system's. */
  tempDir?(requested?: string): string;
  /** Opens a new temporary file in `dir` for put to spool a stream into. */
  createTemp?(dir: string): Promise<TempFile>;
  /** Reads the file once, resolving its whole sha256 and the size, sha256 and md5 of each part of `partSize` bytes (an empty file is one empty part). */
  hashParts?(
    path: string,
    partSize: number,
    signal?: AbortSignal,
  ): Promise<{ sha256: string; parts: Required<StoredPart>[] }>;
  /** Reads `length` bytes from `offset`, fewer at the end of the file. */
  readRange?(
    path: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
}

/** Internal: what put and putFile tell an inspector before sending any byte. */
export interface InspectedContent {
  hash: string;
  size: number;
  /** The first HEAD_BYTES bytes, or fewer when the content is shorter. */
  head: Uint8Array;
  /** The whole content from its start; may be called many times. */
  open(): ReadableStream<Uint8Array>;
  signal?: AbortSignal;
}

/** Internal: a hook that sees content before it is stored and refuses it by throwing. */
export interface Inspector {
  /** Exact length from putStream, independent of any rule cap. */
  declaredSize?: number;
  maxSize?: number;
  /** The error thrown when content passes `maxSize`. */
  tooLong?(): Error;
  inspect(content: InspectedContent): Promise<void> | void;
}

export const INSPECT: unique symbol = Symbol("grovestore.inspect");

/** The inspector set on a call's options, possibly inherited through the prototype. */
export function inspectorOf(options: unknown): Inspector | undefined {
  const found = (options as { [INSPECT]?: unknown } | null | undefined)?.[INSPECT];
  return found !== null &&
    typeof found === "object" &&
    typeof (found as Inspector).inspect === "function"
    ? (found as Inspector)
    : undefined;
}

async function fileHead(
  files: LocalFiles,
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (files.readRange) return files.readRange(path, 0, HEAD_BYTES, signal);
  return streamHead(files.read(path));
}

/** Internal: the first HEAD_BYTES bytes of a stream, which is cancelled after them. */
export async function streamHead(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let have = 0;
  try {
    while (have < HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      have += value.length;
    }
  } finally {
    cancelSource(reader);
  }
  const head = new Uint8Array(Math.min(have, HEAD_BYTES));
  let at = 0;
  for (const chunk of chunks) {
    if (at >= head.length) break;
    head.set(chunk.subarray(0, head.length - at), at);
    at += chunk.length;
  }
  return head;
}

/** A temporary file holding a stream's bytes until their hash is known. */
export interface TempFile {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  /** Reads the file from its start; each call reopens it. */
  read(): ReadableStream<Uint8Array>;
  remove(): Promise<void>;
}

// A function, not a constant: the adapter modules import this one.
let platform: { adapters: () => StoreAdapter[]; files?: LocalFiles } = {
  adapters: () => [httpsAdapter, memoryAdapter, s3Adapter],
};

/** Installs the runtime's built-in adapters and file access; called once by blob-store.ts on Node. */
export function usePlatform(next: { adapters: () => StoreAdapter[]; files?: LocalFiles }): void {
  platform = next;
}

/** Whether this runtime has a file system for putFile, getFile and a put of a stream; the suite skips their checks without one. */
export function hasLocalFiles(): boolean {
  return platform.files !== undefined;
}

function requireFiles(operation: "putFile" | "getFile"): LocalFiles {
  if (!platform.files) {
    throw new StoreError(
      "unsupported",
      `${operation} needs a file system, which this runtime does not have`,
      { details: { operation } },
    );
  }
  return platform.files;
}

export function validMaxSize(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

/** Validate put options and apply the tighter limit to the original bytes. */
export function putLimits(options?: PutSourceOptions) {
  const operation = "put";
  const givenMax = options?.maxSize;
  if (!validMaxSize(givenMax)) {
    throw new StoreError("invalid_input", "put takes a maxSize, a non-negative integer", {
      details: { operation, maxSize: givenMax },
    });
  }
  const inspector = inspectorOf(options);
  const inspectorCaps =
    inspector?.maxSize !== undefined && (givenMax === undefined || inspector.maxSize < givenMax);
  const maxSize = inspectorCaps ? inspector?.maxSize : givenMax;
  const tempDir = options?.tempDir;
  if (tempDir !== undefined && (typeof tempDir !== "string" || tempDir === "")) {
    throw new StoreError("invalid_input", "put takes a tempDir, a folder path", {
      details: { operation, tempDir },
    });
  }
  const tooLong = () =>
    (inspectorCaps ? inspector?.tooLong?.() : undefined) ??
    new StoreError("invalid_input", "The source is longer than maxSize", {
      details: { operation, maxSize },
    });

  return {
    inspector,
    tempDir,
    checkSize(size: number) {
      if (maxSize !== undefined && size > maxSize) throw tooLong();
    },
  };
}

/** Internal: keep a one-shot body for later writes while its first destination reads it. */
export async function replayFile(): Promise<TempFile | undefined> {
  const files = platform.files;
  if (!files?.createTemp || !files.tempDir) return undefined;
  return openTemp(files.createTemp.bind(files), files.tempDir());
}

// Classify disk errors before a downstream reader can mistake them for bad input.
async function openTemp(
  create: (dir: string) => Promise<TempFile>,
  dir: string,
): Promise<TempFile> {
  async function writing<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw tempFailure(error, dir);
    }
  }
  const file = await writing(() => create(dir));
  return {
    write: (bytes) => writing(() => file.write(bytes)),
    close: () => writing(() => file.close()),
    read: () => file.read(),
    remove: () => file.remove(),
  };
}

/** A stream of unknown size spooled into a temporary file, hashed on the way. */
export interface Spooled {
  temp: TempFile;
  hash: string;
  size: number;
  dir: string;
  /** The first `headBytes` bytes, or fewer when the stream is shorter. */
  head: Uint8Array;
}

/**
 * Reads a stream into a temporary file, hashing it and refusing it past maxSize; the caller removes the file.
 * Unsupported where the runtime has no file system: holding the stream would take memory as large as it is.
 * On failure the stream is cancelled and the file removed.
 */
export async function spoolStream(
  source: ReadableStream<Uint8Array>,
  options: {
    operation: string;
    tempDir?: string;
    checkSize(size: number): void;
    signal?: AbortSignal;
    onChunk?: (count: number) => void;
    /** How many leading bytes to keep in `head`; none by default. */
    headBytes?: number;
  },
): Promise<Spooled> {
  const { operation, tempDir, checkSize, signal, onChunk } = options;
  checkUnreadStream(source, operation);
  const files = platform.files;
  const createTemp = files?.createTemp;
  const tempDirOf = files?.tempDir;
  if (!files || !createTemp || !tempDirOf) {
    throw new StoreError(
      "unsupported",
      "put of a stream needs a file system; pass bytes, a string, an ArrayBuffer or a Blob, or use putStream with the hash",
      { details: { operation } },
    );
  }
  const reader = source.getReader();
  let temp: TempFile | undefined;
  try {
    const dir = tempDirOf.call(files, tempDir);
    temp = await openTemp(createTemp.bind(files), dir);
    const digest = createHash("sha256");
    let count = 0;
    const head = new Uint8Array(options.headBytes ?? 0);
    let headLength = 0;
    for (;;) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await raceAbort(signal, () => reader.read());
      } catch (error) {
        throwIfAborted(signal);
        throw sourceFailure(error, { operation });
      }
      if (result.done) break;
      count += result.value.length;
      checkSize(count);
      onChunk?.(count);
      digest.update(result.value);
      if (headLength < head.length) {
        const take = result.value.subarray(0, head.length - headLength);
        head.set(take, headLength);
        headLength += take.length;
      }
      await temp.write(result.value);
    }
    await temp.close();
    return {
      temp,
      hash: digest.digest("hex"),
      size: count,
      dir,
      head: head.subarray(0, headLength),
    };
  } catch (error) {
    cancelSource(reader, signal?.aborted ? signal.reason : error);
    await temp?.close().catch(noop);
    await temp?.remove().catch(noop);
    throwIfAborted(signal);
    throw error;
  }
}

type Learned = Partial<Record<StoreOperation, OperationReport>>;

type Sender = (
  hash: string,
  open: StreamSource,
  size: number,
  signal: AbortSignal | undefined,
  refresh?: boolean,
) => Promise<void>;

// Some backends list objects to obtain the identity for a conditional delete.
// Finish those reads before a sweep or mirror starts applying removals.
export type PreparedRemoval = (signal?: AbortSignal) => Promise<RemoveResult>;
type PrepareRemoval = (
  hash: string,
  condition: RemoveCondition,
  signal?: AbortSignal,
) => Promise<PreparedRemoval>;
export const prepareRemoval = Symbol("prepareRemoval");
export type ListingRemovalBackend = StoreBackend & { [prepareRemoval]: PrepareRemoval };
const preparers = new WeakMap<object, PrepareRemoval>();

export function removalPreparerOf(store: object) {
  return preparers.get(store);
}

const senders = new WeakMap<object, Sender>();
export type FileRecords = RecordStore &
  Pick<StoreBackend, "writeIdentity"> & {
    refreshBlob(hash: string, size: number, signal?: AbortSignal): Promise<void>;
  };
const recordStores = new WeakMap<object, FileRecords>();
const originalStores = new WeakMap<object, OriginalStore>();

/** Internal, not exported by the package: the originals a store's backend can read and copy, when it can. */
export function originalsOf(store: object): OriginalStore | undefined {
  return originalStores.get(store);
}

function checkOriginalKey(key: unknown, what: string, allowEmpty: boolean): void {
  if (typeof key !== "string" || (!allowEmpty && key === "") || key.includes("\0")) {
    throw new StoreError("invalid_input", `An original ${what} must be a string without NUL`, {
      details: { [what]: key },
    });
  }
}

/** Internal, not exported by the package: the records a store's backend keeps, when it keeps any. */
export function recordsOf(store: object): FileRecords | undefined {
  return recordStores.get(store);
}

/** Internal, not exported by the package: lets a wrapper of a store reach the same records. */
export function shareRecords(from: object, to: object): void {
  const prepare = preparers.get(from);
  if (prepare) preparers.set(to, prepare);
  const records = recordStores.get(from);
  if (records) recordStores.set(to, records);
}

const RECORD_KEY = /^[a-z0-9._~@-]+(?:\/[a-z0-9._~@-]+)*$/;

function checkRecordKey(key: unknown, what = "key"): void {
  const ok =
    typeof key === "string" &&
    RECORD_KEY.test(key) &&
    key.split("/").every((part) => part !== "." && part !== "..");
  if (!ok) {
    throw new StoreError("invalid_input", `The record ${what} is not valid`, {
      details: { [what]: key },
    });
  }
}

/** Internal, not exported by the package: sends the bytes `open` reads, each time the backend asks for them, verified against hash and size. */
export async function sendReopenable(
  store: object,
  hash: string,
  open: StreamSource,
  size: number,
  signal: AbortSignal | undefined,
  refresh?: boolean,
): Promise<void> {
  const sender = senders.get(store);
  if (!sender) throw new TypeError("The store was not opened by a StoreRegistry");
  await sender(hash, open, size, signal, refresh);
}

export function tooLarge(hash: string, max: number): StoreError {
  return new StoreError(
    "unsupported",
    `The blob is larger than maxGetBytes (${max}); read it with getStream or getFile`,
    { details: { operation: "get", hash, maxGetBytes: max } },
  );
}

const DEFAULT_PART_BYTES = 8 * 1024 * 1024;

interface UploadToken {
  v: 1;
  store: string;
  hash: string;
  size: number;
  partSize: number;
  id: string;
}

function wrapBackendAsStore(
  uri: URL,
  backend: StoreBackend,
  learned: Learned = {},
  maxGetBytes?: number,
  observer?: StoreObserver,
): BlobStore {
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

  async function send(
    hash: string,
    source: StreamSource,
    size: number,
    signal: AbortSignal | undefined,
    refresh?: boolean,
    progress?: Reporter,
    input?: "spooled" | "single-use",
  ): Promise<void> {
    const options = { size, signal, ...(refresh ? { refresh: true } : {}) };
    if (progress) {
      const open = source;
      source = () => {
        const wrapper: ReadableStream<Uint8Array> = countingStream(
          open(),
          (bytes) => {
            if (input !== "spooled" && !drained.has(wrapper)) progress.update(bytes);
          },
          () => {},
        );
        return wrapper;
      };
    }
    if (input === "single-use") singleUse.add(source);
    const result = await settleWrite(signal, async (): Promise<void | "held"> => {
      if (backend.putStream) {
        const putStream = backend.putStream;
        return learn("put", () => guarded(() => putStream.call(backend, hash, source, options)));
      }
      const put = backend.put;
      if (!put) return;
      return learn("put", () =>
        guarded(async () =>
          put.call(backend, hash, await collect(source()), {
            signal,
            ...(refresh ? { refresh: true } : {}),
          }),
        ),
      );
    });
    progress?.finish(size, size, result === "held");
  }

  async function openVerified(
    hash: string,
    signal: AbortSignal | undefined,
    maxBytes?: number,
  ): Promise<ReadableStream<Uint8Array>> {
    throwIfAborted(signal);
    checkHash(hash);
    const raw = await raceAbort(
      signal,
      () =>
        learn("get", () =>
          guarded(async () =>
            backend.getStream
              ? backend.getStream(hash, maxBytes === undefined ? { signal } : { signal, maxBytes })
              : bytesStream(await backend.get(hash, { signal })),
          ),
        ),
      cancelSource,
    );
    return verified(raw, hash, undefined, wrapBackend, signal);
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
        cancelSource(reader);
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

  function tokenError(message: string): StoreError {
    return new StoreError("invalid_input", message, {
      details: { operation: "putFile", reason: "token" },
    });
  }

  function parseToken(token: unknown): UploadToken {
    let value: unknown;
    try {
      value = JSON.parse(String(token));
    } catch {
      throw tokenError("The resume token is not valid");
    }
    const t = value as Partial<UploadToken> | null;
    if (
      typeof t !== "object" ||
      t === null ||
      t.v !== 1 ||
      typeof t.store !== "string" ||
      typeof t.hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(t.hash) ||
      !Number.isSafeInteger(t.size) ||
      (t.size as number) < 0 ||
      !Number.isSafeInteger(t.partSize) ||
      (t.partSize as number) < 1 ||
      typeof t.id !== "string"
    ) {
      throw tokenError("The resume token is not valid");
    }
    if (t.store !== shown) throw tokenError("The resume token belongs to another store");
    return t as UploadToken;
  }

  function requireParts(): PartUpload {
    if (!backend.parts) {
      throw new StoreError("unsupported", `The ${scheme} store does not resume uploads`, {
        details: { operation: "putFile" },
      });
    }
    return backend.parts;
  }

  async function inspectFile(
    options: PutFileOptions | undefined,
    files: LocalFiles,
    path: string,
    hash: string,
    size: number,
  ): Promise<void> {
    const inspector = inspectorOf(options);
    if (!inspector) return;
    const signal = options?.signal;
    if (inspector.maxSize !== undefined && size > inspector.maxSize) {
      throw (
        inspector.tooLong?.() ??
        new StoreError("invalid_input", "The file is longer than maxSize", {
          details: { operation: "putFile", path, maxSize: inspector.maxSize },
        })
      );
    }
    let head: Uint8Array;
    try {
      head = await fileHead(files, path, signal);
    } catch (error) {
      throwIfAborted(signal);
      throw new StoreError("invalid_input", "The file cannot be read", {
        details: { operation: "putFile", path },
        cause: error,
      });
    }
    await inspector.inspect({
      hash,
      size,
      head,
      open: () => files.read(path),
      ...(signal ? { signal } : {}),
    });
    throwIfAborted(signal);
  }

  async function putResumable(
    path: string,
    options: PutFileOptions,
    files: LocalFiles,
    refresh: boolean,
  ): Promise<string> {
    const signal = options.signal;
    const parts = requireParts();
    const { hashParts, readRange } = files;
    if (!hashParts || !readRange) {
      throw new StoreError(
        "unsupported",
        "Resumable uploads need a file system with ranged reads",
        {
          details: { operation: "putFile" },
        },
      );
    }
    const { partSize: requested, resume, onResumeToken } = options;
    if (
      requested !== undefined &&
      !(typeof requested === "number" && Number.isSafeInteger(requested) && requested > 0)
    ) {
      throw new StoreError("invalid_input", "putFile takes a partSize, a positive integer", {
        details: { operation: "putFile", partSize: requested },
      });
    }
    const token = resume === undefined ? undefined : parseToken(resume);
    let statted: number;
    try {
      statted = await files.size(path);
    } catch (error) {
      throwIfAborted(signal);
      throw new StoreError("invalid_input", "The file cannot be read", {
        details: { operation: "putFile", path },
        cause: error,
      });
    }
    const partSize =
      token?.partSize ??
      Math.max(
        requested ?? DEFAULT_PART_BYTES,
        parts.minPartBytes,
        Math.ceil(statted / parts.maxParts),
      );
    if (token === undefined && partSize > parts.maxPartBytes) {
      throw new StoreError("invalid_input", "The file is too large for the store's parts", {
        details: { operation: "putFile", path, partSize, maxPartBytes: parts.maxPartBytes },
      });
    }
    let local: Awaited<ReturnType<NonNullable<LocalFiles["hashParts"]>>>;
    try {
      local = await hashParts.call(files, path, partSize, signal);
    } catch (error) {
      throwIfAborted(signal);
      throw new StoreError("invalid_input", "The file cannot be read", {
        details: { operation: "putFile", path },
        cause: error,
      });
    }
    const hash = local.sha256;
    // The single read decides the size; the stat only sized the parts.
    const size = local.parts.reduce((sum, part) => sum + part.size, 0);
    const changed = (): StoreError =>
      new StoreError("hash_mismatch", "The file changed since the upload began", {
        details: {
          operation: "putFile",
          path,
          hash: token?.hash ?? hash,
          reason: "changed",
        },
      });
    if (token && (token.hash !== hash || token.size !== size)) throw changed();
    if (!token && local.parts.length > parts.maxParts) throw changed();
    if (inspectorOf(options)) await inspectFile(options, files, path, hash, size);
    const progress = progressReporter(options.onProgress, size);
    const held = () =>
      raceAbort(signal, () => learn("has", () => guarded(() => backend.has(hash, { signal }))));
    const dropParts = async (id: string) => {
      if (!parts.removesParts) return;
      const settle = AbortSignal.timeout(ABORT_SETTLE_MS);
      await raceAbort(settle, () =>
        guarded(() => parts.abandon(hash, id, { signal: settle })),
      ).catch(noop);
    };
    let id: string;
    let stored: StoredPart[] = [];
    if (token) {
      if (await held()) {
        if (refresh) {
          await send(
            hash,
            () =>
              verified(
                files.read(path),
                hash,
                size,
                (error) => sourceFailure(error, { operation: "putFile", hash, path }),
                signal,
              ),
            size,
            signal,
            refresh,
            progress,
          );
        } else progress?.finish(size, size, true);
        await dropParts(token.id);
        return hash;
      }
      id = token.id;
      stored = await raceAbort(signal, () => guarded(() => parts.listParts(hash, id, { signal })));
    } else {
      if (!refresh && (await held())) {
        progress?.finish(size, size, true);
        return hash;
      }
      id = await raceAbort(
        signal,
        () => learn("put", () => guarded(() => parts.begin(hash, size, { signal }))),
        (late) => void dropParts(late),
      );
      const issued: UploadToken = { v: 1, store: shown, hash, size, partSize, id };
      try {
        const result: unknown = onResumeToken?.(JSON.stringify(issued));
        if (result !== null && typeof result === "object" && "then" in result) {
          Promise.resolve(result).catch(noop);
        }
      } catch {
        // A callback that fails does not stop the upload.
      }
    }
    const have = new Set<number>();
    for (const part of stored) {
      const mine = Number.isSafeInteger(part.number) ? local.parts[part.number - 1] : undefined;
      if (!mine) continue;
      // The whole file matches the token, so a stored part that differs is a bad part to send again.
      if (
        part.size !== mine.size ||
        (part.sha256 !== undefined && part.sha256 !== mine.sha256) ||
        (part.md5 !== undefined && part.md5 !== mine.md5)
      ) {
        continue;
      }
      if (part.sha256 !== undefined || part.md5 !== undefined) have.add(part.number);
    }
    let done = 0;
    for (const number of have) done += local.parts[number - 1]?.size ?? 0;
    progress?.update(done);
    let sent = 0;
    for (const mine of local.parts) {
      if (have.has(mine.number)) continue;
      throwIfAborted(signal);
      let bytes: Uint8Array;
      try {
        bytes = await readRange.call(files, path, (mine.number - 1) * partSize, mine.size, signal);
      } catch (error) {
        throwIfAborted(signal);
        throw new StoreError("invalid_input", "The file cannot be read", {
          details: { operation: "putFile", path },
          cause: error,
        });
      }
      if (
        bytes.length !== mine.size ||
        createHash("sha256").update(bytes).digest("hex") !== mine.sha256 ||
        createHash("md5").update(bytes).digest("hex") !== mine.md5
      ) {
        throw changed();
      }
      await settleWrite(signal, () =>
        learn("put", () =>
          guarded(() =>
            parts.sendPart(
              hash,
              id,
              { number: mine.number, bytes, sha256: mine.sha256, md5: mine.md5 },
              { signal },
            ),
          ),
        ),
      );
      sent += mine.size;
      done += mine.size;
      progress?.update(done);
    }
    await settleWrite(signal, () =>
      learn("put", () =>
        guarded(() =>
          parts.complete(hash, id, local.parts, { signal, ...(refresh ? { refresh: true } : {}) }),
        ),
      ),
    );
    progress?.finish(size, size);
    meterOf(options)?.(sent);
    return hash;
  }

  const store: BlobStore = {
    uri: shown,
    async describe(options) {
      const signal = options?.signal;
      throwIfAborted(signal);
      const reported = await raceAbort(signal, () => guarded(() => backend.describe({ signal })));
      const implemented: Record<StoreOperation, boolean> = {
        put: backend.put !== undefined || backend.putStream !== undefined,
        get: true,
        has: true,
        list: backend.list !== undefined || backend.listEntries !== undefined,
        remove: backend.remove !== undefined || backend.removeIf !== undefined,
        share: backend.share !== undefined,
        upload: backend.uploadLink !== undefined,
      };
      const operations = {} as Record<StoreOperation, OperationReport>;
      for (const op of STORE_OPERATIONS) {
        const seen = learned[op];
        const said = reported.operations?.[op];
        // What a call or credential answer showed outweighs the adapter's own report.
        const report: OperationReport = !implemented[op]
          ? { state: "unsupported", learnedBy: "adapter" }
          : (seen ?? said ?? { state: "unknown", learnedBy: "adapter" });
        // A child report can describe resume options the opened backend cannot handle.
        operations[op] =
          op === "put" || op === "list"
            ? { state: report.state, learnedBy: report.learnedBy }
            : report;
        if (op === "share" && implemented[op] && backend.shareMaxExpiresInS !== undefined) {
          operations[op] = { ...operations[op], maxExpiresInS: backend.shareMaxExpiresInS };
        }
        if (op === "upload" && implemented[op] && backend.uploadMaxExpiresInS !== undefined) {
          operations[op] = { ...operations[op], maxExpiresInS: backend.uploadMaxExpiresInS };
        }
        if (op === "list" && implemented[op] && backend.resumesList === true) {
          operations[op] = { ...operations[op], resumes: true };
        }
        if (op === "put" && implemented[op] && backend.parts) {
          operations[op] = {
            ...operations[op],
            resumes: true,
            removesParts: backend.parts.removesParts,
          };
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
    async put(source: PutSource, options?: PutSourceOptions) {
      const signal = options?.signal;
      throwIfAborted(signal);
      const refresh = wantsRefresh(options);
      requireWrite();
      const operation = "put";
      const { inspector, tempDir, checkSize } = putLimits(options);

      async function putBytes(bytes: Uint8Array): Promise<string> {
        const progress = progressReporter(options?.onProgress, bytes.length);
        checkSize(bytes.length);
        const hash = sha256(bytes);
        if (inspector) {
          await inspector.inspect({
            hash,
            size: bytes.length,
            head: bytes.subarray(0, HEAD_BYTES),
            open: () => bytesStream(bytes),
            ...(signal ? { signal } : {}),
          });
          throwIfAborted(signal);
        }
        if (backend.put) {
          const put = backend.put;
          const result = await settleWrite(signal, () =>
            learn("put", () =>
              guarded(() =>
                put.call(backend, hash, bytes, { signal, ...(refresh ? { refresh: true } : {}) }),
              ),
            ),
          );
          progress?.finish(bytes.length, bytes.length, result === "held");
        } else {
          await send(
            hash,
            () =>
              signal
                ? verified(bytesStream(bytes), hash, bytes.length, wrapBackend, signal)
                : bytesStream(bytes),
            bytes.length,
            signal,
            refresh,
            progress,
          );
        }
        return hash;
      }

      if (source instanceof Uint8Array) return putBytes(source);
      if (typeof source === "string") return putBytes(new TextEncoder().encode(source));
      if (source instanceof ArrayBuffer) return putBytes(new Uint8Array(source));

      if (typeof Blob !== "undefined" && source instanceof Blob) {
        const blob = source;
        checkSize(blob.size);
        const size = blob.size;
        const digest = createHash("sha256");
        const reader = blob.stream().getReader();
        try {
          for (;;) {
            let result: Awaited<ReturnType<typeof reader.read>>;
            try {
              result = await raceAbort(signal, () => reader.read());
            } catch (error) {
              throwIfAborted(signal);
              throw sourceFailure(error, { operation });
            }
            if (result.done) break;
            digest.update(result.value);
          }
        } catch (error) {
          cancelSource(reader, signal?.aborted ? signal.reason : error);
          throw error;
        }
        const hash = digest.digest("hex");
        if (inspector) {
          const head = new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer());
          await inspector.inspect({
            hash,
            size,
            head,
            open: () => blob.stream(),
            ...(signal ? { signal } : {}),
          });
          throwIfAborted(signal);
        }
        await send(
          hash,
          () =>
            verified(
              blob.stream(),
              hash,
              size,
              (e) => sourceFailure(e, { operation, hash }),
              signal,
            ),
          size,
          signal,
          refresh,
          progressReporter(options?.onProgress, size),
        );
        return hash;
      }

      if (source instanceof ReadableStream) {
        const progress = progressReporter(options?.onProgress, inspector?.declaredSize);
        const {
          temp: file,
          hash,
          size: count,
          head,
        } = await spoolStream(source, {
          operation,
          tempDir,
          checkSize,
          signal,
          onChunk: (count) => progress?.update(count),
          headBytes: inspector ? HEAD_BYTES : 0,
        });
        try {
          if (inspector) {
            await inspector.inspect({
              hash,
              size: count,
              head,
              open: () => file.read(),
              ...(signal ? { signal } : {}),
            });
            throwIfAborted(signal);
          }
          // Sent under the stream's hash and size, so bytes that differ from them fail hash_mismatch;
          // each call to the source reopens the file, so a backend can restart the write.
          await send(
            hash,
            () => verified(file.read(), hash, count, wrapBackend, signal),
            count,
            signal,
            refresh,
            progress,
            "spooled",
          );
          return hash;
        } catch (error) {
          throwIfAborted(signal);
          throw error;
        } finally {
          await file.close().catch(noop);
          await file.remove().catch(noop);
        }
      }

      throw new StoreError(
        "invalid_input",
        "put takes a string, Uint8Array, ArrayBuffer, Blob or ReadableStream",
        { details: { operation } },
      );
    },
    async putStream(hash, stream, options) {
      const { signal, size } = checkPutStream(hash, stream, options);
      const refresh = wantsRefresh(options);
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
          return verified(
            stream,
            hash,
            size,
            (error) => sourceFailure(error, { operation: "putStream", hash }),
            signal,
          );
        },
        size,
        signal,
        refresh,
        progressReporter(options?.onProgress, size),
        "single-use",
      );
      return hash;
    },
    async getStream(hash, options) {
      const stream = await openVerified(hash, options?.signal);
      const progress = progressReporter(options?.onProgress);
      if (!progress) return stream;
      return countingStream(
        stream,
        (bytes) => progress.update(bytes),
        (bytes) => progress.finish(bytes, bytes),
      );
    },
    async putFile(path, options) {
      const signal = options?.signal;
      throwIfAborted(signal);
      const files = requireFiles("putFile");
      const refresh = wantsRefresh(options);
      requireWrite();
      if (options?.onResumeToken !== undefined || options?.resume !== undefined) {
        return putResumable(path, options, files, refresh);
      }
      let size: number;
      let hash: string;
      try {
        size = await files.size(path);
        hash = await files.hash(path, signal);
      } catch (error) {
        throwIfAborted(signal);
        throw new StoreError("invalid_input", "The file cannot be read", {
          details: { operation: "putFile", path },
          cause: error,
        });
      }
      if (inspectorOf(options)) await inspectFile(options, files, path, hash, size);
      await send(
        hash,
        () =>
          verified(
            files.read(path),
            hash,
            size,
            (error) => sourceFailure(error, { operation: "putFile", hash, path }),
            signal,
          ),
        size,
        signal,
        refresh,
        progressReporter(options?.onProgress, size),
      );
      meterOf(options)?.(size);
      return hash;
    },
    async getFile(hash, path, options) {
      const signal = options?.signal;
      throwIfAborted(signal);
      const files = requireFiles("getFile");
      checkHash(hash);
      if (typeof path !== "string" || path === "") {
        throw new StoreError("invalid_input", "getFile takes a path", {
          details: { operation: "getFile", path },
        });
      }
      const raw = await raceAbort(
        signal,
        () =>
          learn("get", () =>
            guarded(async () =>
              backend.getStream
                ? backend.getStream(hash, { signal })
                : bytesStream(await backend.get(hash, { signal })),
            ),
          ),
        cancelSource,
      );
      const resume = backend.getRange;
      const progress = progressReporter(options?.onProgress);
      let reader = raw.getReader();
      let target: TargetFile | undefined;
      try {
        target = await files.create(path);
        const digest = createHash("sha256");
        let count = 0;
        let idle = 0;
        let resumed = false;
        let before = 0;
        for (;;) {
          let result: Awaited<ReturnType<typeof reader.read>>;
          try {
            const current = reader;
            result = await raceAbort(signal, () => current.read());
          } catch (error) {
            throwIfAborted(signal);
            const failure = wrapBackend(error);
            if (resumed && count === before) idle++;
            else idle = 0;
            if (!resume || failure.kind !== "unavailable" || idle >= RESUMES) {
              throw failure;
            }
            resumed = true;
            before = count;
            try {
              const read = await raceAbort(
                signal,
                () =>
                  learn("get", () =>
                    guarded(() => resume.call(backend, hash, { offset: count }, { signal })),
                  ),
                (late) => cancelSource(late.stream),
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
          await target.write(result.value);
          progress?.update(count);
        }
        checkStreamContent(hash, undefined, digest.digest("hex"), count);
        await target.close();
        throwIfAborted(signal);
        await target.commit();
        progress?.finish(count, count);
        meterOf(options)?.(count);
      } catch (error) {
        cancelSource(reader, signal?.aborted ? signal.reason : undefined);
        await target?.discard().catch(noop);
        throwIfAborted(signal);
        throw targetFailure(error, hash, path);
      }
    },
    async get(hash, options) {
      const signal = options?.signal;
      throwIfAborted(signal);
      checkHash(hash);
      if (maxGetBytes !== undefined) return readCapped(hash, signal, maxGetBytes);
      const bytes = await raceAbort(signal, () =>
        learn("get", () => guarded(() => backend.get(hash, { signal }))),
      );
      const actual = sha256(bytes);
      if (actual !== hash) {
        throw new StoreError("hash_mismatch", "The bytes read do not match the requested hash", {
          details: { hash, actual },
        });
      }
      return bytes;
    },
    blob(hash) {
      checkHash(hash);
      const decode = async (options?: CallOptions): Promise<string> => {
        const bytes = await store.get(hash, options);
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch (cause) {
          throw new StoreError("invalid_input", "The blob is not valid UTF-8 text", {
            details: { operation: "get", hash, reason: "not_utf8" },
            cause,
          });
        }
      };
      const handle: BlobHandle = {
        hash,
        bytes: (options) => store.get(hash, options),
        text: decode,
        async json<T = unknown>(options?: CallOptions): Promise<T> {
          const text = await decode(options);
          try {
            return JSON.parse(text) as T;
          } catch (cause) {
            throw new StoreError("invalid_input", "The blob is not valid JSON", {
              details: { operation: "get", hash, reason: "not_json" },
              cause,
            });
          }
        },
        async blob(options) {
          return new Blob([(await store.get(hash, options)) as Uint8Array<ArrayBuffer>]);
        },
        stream: (options) => store.getStream(hash, options),
        file: (path, options) => store.getFile(hash, path, options),
        stat: (options) => store.stat(hash, options),
        exists: (options) => store.has(hash, options),
      };
      const share = store.share;
      if (share) handle.share = (options) => share.call(store, hash, options);
      const remove = store.remove;
      if (remove) handle.remove = (options) => remove.call(store, hash, options);
      return handle;
    },
    async has(hash, options) {
      const signal = options?.signal;
      throwIfAborted(signal);
      checkHash(hash);
      return raceAbort(signal, () =>
        learn("has", () => guarded(() => backend.has(hash, { signal }))),
      );
    },
    async stat(hash, options) {
      const signal = options?.signal;
      throwIfAborted(signal);
      checkHash(hash);
      if (!backend.stat) {
        const reader = (await openVerified(hash, signal)).getReader();
        let size = 0;
        for (let next = await reader.read(); !next.done; next = await reader.read())
          size += next.value.byteLength;
        return { size };
      }
      const backendStat = backend.stat;
      const reported = await raceAbort(signal, () =>
        learn("has", () => guarded(() => backendStat.call(backend, hash, { signal }))),
      );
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
    readonly() {
      const view: Record<string, unknown> = {
        uri: shown,
        async describe(options?: CallOptions) {
          const full = await store.describe(options);
          const none: OperationReport = { state: "unsupported", learnedBy: "adapter" };
          return {
            ...full,
            readonly: true,
            operations: { ...full.operations, put: none, remove: none, share: none, upload: none },
          };
        },
        get: (hash: string, options?: CallOptions) => store.get(hash, options),
        has: (hash: string, options?: CallOptions) => store.has(hash, options),
        stat: (hash: string, options?: CallOptions) => store.stat(hash, options),
        getStream: (hash: string, options?: ReadOptions) => store.getStream(hash, options),
        getFile: (hash: string, path: string, options?: ReadOptions) =>
          store.getFile(hash, path, options),
        blob(hash: string): ReadonlyBlobHandle {
          const { share: _share, remove: _remove, ...reads } = store.blob(hash);
          return Object.freeze(reads);
        },
      };
      const { getRangeUnverified, list, listEntries } = store;
      if (getRangeUnverified)
        view.getRangeUnverified = (hash: string, range: ByteRange, options?: CallOptions) =>
          getRangeUnverified.call(store, hash, range, options);
      if (list) view.list = (options?: ListOptions) => list.call(store, options);
      if (listEntries)
        view.listEntries = (options?: ListOptions) => listEntries.call(store, options);
      view.readonly = () => frozen;
      const frozen = Object.freeze(view) as unknown as ReadonlyBlobStore;
      return frozen;
    },
  };

  const { getRange } = backend;
  if (getRange) {
    store.getRangeUnverified = async (hash, range, options) => {
      const signal = options?.signal;
      throwIfAborted(signal);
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
      const request = backendRange({ offset, length });
      const read = await raceAbort(
        signal,
        () => learn("get", () => guarded(() => getRange.call(backend, hash, request, { signal }))),
        (late) => cancelSource(late.stream),
      );
      return sliceStream(read.stream, offset - checkedStart(read.start, offset), length, signal);
    };
  }

  const abandonParts = backend.parts;
  if (abandonParts) {
    store.abandonUpload = async (token, options) => {
      const signal = options?.signal;
      throwIfAborted(signal);
      const { hash, id } = parseToken(token);
      if (!abandonParts.removesParts) return false;
      return raceAbort(signal, () =>
        learn("put", () => guarded(() => abandonParts.abandon(hash, id, { signal }))),
      );
    };
  }

  const { list, listEntries, remove, removeIf, share, uploadLink } = backend;
  function wrapList<T>(
    iterate: (options?: ListOptions) => AsyncIterable<T>,
    hashOf: (value: T) => string,
  ) {
    return (options?: ListOptions): AsyncIterableIterator<T> => {
      const signal = options?.signal;
      const after = options?.after;
      const args = after === undefined ? { signal } : { signal, after };
      let inner: AsyncIterator<T> | undefined;
      let first = true;
      let finished = false;
      let onAbort: (() => void) | undefined;
      const closeInner = () => {
        const open = inner;
        inner = undefined;
        return open?.return?.();
      };
      const finish = () => {
        finished = true;
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        onAbort = undefined;
      };
      const iterator: AsyncIterableIterator<T> = {
        async next() {
          if (finished) return { done: true, value: undefined };
          try {
            throwIfAborted(signal);
            if (after !== undefined) {
              if (typeof after !== "string" || !/^[0-9a-f]{64}$/.test(after)) {
                throw new StoreError(
                  "invalid_input",
                  "after must be a 64-character lowercase hex hash",
                  {
                    details: { operation: "list" },
                  },
                );
              }
              if (backend.resumesList !== true) {
                throw new StoreError(
                  "unsupported",
                  "This store cannot continue a listing after a hash",
                  {
                    details: { operation: "list" },
                  },
                );
              }
            }
            if (signal && !onAbort) {
              onAbort = () => void closeInner()?.catch(noop);
              signal.addEventListener("abort", onAbort, { once: true });
            }
            const current = (inner ??= iterate
              .call(backend, includesRemovalMarkers(options) ? markerSweep(args) : args)
              [Symbol.asyncIterator]());
            let result = await raceAbort(signal, () => current.next());
            while (!result.done && after !== undefined && !(hashOf(result.value) > after)) {
              result = await raceAbort(signal, () => current.next());
            }
            if (result.done) {
              finish();
              learned.list = { state: "allowed", learnedBy: "probe" };
              return { done: true, value: undefined };
            }
            if (first) learned.list = { state: "allowed", learnedBy: "probe" };
            first = false;
            return result;
          } catch (error) {
            finish();
            if (signal?.aborted) {
              void closeInner()?.catch(noop);
              throw signal.reason;
            }
            const wrapped = wrapBackend(error);
            if (wrapped.kind === "forbidden") {
              learned.list = { state: "denied", learnedBy: "probe" };
            }
            throw wrapped;
          }
        },
        async return() {
          finish();
          await closeInner();
          return { done: true, value: undefined };
        },
        async throw(error?: unknown) {
          finish();
          await closeInner()?.catch(noop);
          throw error;
        },
        [Symbol.asyncIterator]() {
          return iterator;
        },
      };
      return iterator;
    };
  }
  if (list) store.list = wrapList(list, (hash) => hash);
  if (listEntries) store.listEntries = wrapList(listEntries, (entry) => entry.hash);
  if (removeIf) {
    // Route prepared deletes through the observed store method. Only the exact
    // guard created here can use the lookup, and only on this store.
    const prepared = new WeakMap<RemoveCondition, PreparedRemoval>();
    store.removeIf = async (hash, condition, options) => {
      const signal = options?.signal;
      throwIfAborted(signal);
      checkHash(hash);
      const guard = checkedCondition(condition);
      const run = prepared.get(condition);
      try {
        const result = await raceAbort(signal, () =>
          guarded(() =>
            run
              ? run(signal)
              : removeIf.call(
                  backend,
                  hash,
                  guard,
                  includesRemovalMarkers(options) ? markerSweep({ signal }) : { signal },
                ),
          ),
        );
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
    if (prepareRemoval in backend) {
      const prepare = (backend as ListingRemovalBackend)[prepareRemoval];
      preparers.set(store, async (hash, condition, signal) => {
        throwIfAborted(signal);
        checkHash(hash);
        const guard = checkedCondition(condition);
        const run = await raceAbort(signal, () => guarded(() => prepare(hash, guard, signal)));
        prepared.set(guard, run);
        return (work) => store.removeIf!(hash, guard, { signal: work });
      });
    }
  }
  if (remove) {
    store.remove = async (hash, options) => {
      const signal = options?.signal;
      throwIfAborted(signal);
      checkHash(hash);
      return raceAbort(signal, () =>
        learn("remove", () => guarded(() => remove.call(backend, hash, { signal }))),
      );
    };
  }
  if (share) {
    store.share = async (hash, options) => {
      throwIfAborted(options?.signal);
      checkHash(hash);
      const expiresInS = options?.expiresInS;
      if (typeof expiresInS !== "number" || !Number.isSafeInteger(expiresInS) || expiresInS < 1) {
        throw new StoreError("invalid_input", "share takes expiresInS, a positive integer", {
          details: { operation: "share", expiresInS },
        });
      }
      const response = checkShareResponseOptions(options, backend.shareResponseHeaders === true);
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
      const forBackend: BackendShareOptions = { expiresInS, signal: options.signal, ...response };
      return raceAbort(options.signal, () =>
        learn("share", () => guarded(() => share.call(backend, hash, forBackend))),
      );
    };
  }
  if (uploadLink) {
    store.uploadLink = async (hash, options) => {
      throwIfAborted(options?.signal);
      checkHash(hash);
      const size = options?.size;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
        throw new StoreError("invalid_input", "uploadLink takes size, a non-negative integer", {
          details: { operation: "upload", size },
        });
      }
      const expiresInS = options.expiresInS;
      if (typeof expiresInS !== "number" || !Number.isSafeInteger(expiresInS) || expiresInS < 1) {
        throw new StoreError("invalid_input", "uploadLink takes expiresInS, a positive integer", {
          details: { operation: "upload", expiresInS },
        });
      }
      const max = backend.uploadMaxExpiresInS;
      if (max !== undefined && expiresInS > max) {
        throw new StoreError(
          "invalid_input",
          `uploadLink cannot sign a link longer than ${max} seconds`,
          { details: { operation: "upload", expiresInS, maxExpiresInS: max } },
        );
      }
      return raceAbort(options.signal, () =>
        learn("upload", () => guarded(() => uploadLink.call(backend, hash, options))),
      );
    };
  }
  const records = backend.records;
  if (records) {
    const lookup = backend.writeIdentity;
    recordStores.set(store, {
      async refreshBlob(hash, size, signal) {
        throwIfAborted(signal);
        checkHash(hash);
        requireWrite();
        const refresh = backend[REFRESH_HELD];
        if (!refresh) {
          const stream = await store.getStream(hash, { signal });
          await store.putStream(hash, stream, { size, signal, refresh: true });
          return;
        }
        const held = await settleWrite(signal, () =>
          learn("put", () => guarded(() => refresh.call(backend, hash, size, signal))),
        );
        if (!held)
          throw new StoreError("not_found", "The blob is not in the store", { details: { hash } });
      },
      writeIdentity:
        lookup &&
        (async (hash, options) => {
          const signal = options?.signal;
          throwIfAborted(signal);
          checkHash(hash);
          return raceAbort(signal, () => guarded(() => lookup.call(backend, hash, { signal })));
        }),
      ...(records.maxKeyLength === undefined ? {} : { maxKeyLength: records.maxKeyLength }),
      ...(records.tempPartLength === undefined ? {} : { tempPartLength: records.tempPartLength }),
      async put(key, bytes, options) {
        throwIfAborted(options?.signal);
        checkRecordKey(key);
        requireWrite();
        await raceAbort(options?.signal, () => guarded(() => records.put(key, bytes, options)));
      },
      async get(key, options) {
        throwIfAborted(options?.signal);
        checkRecordKey(key);
        return raceAbort(options?.signal, () => guarded(() => records.get(key, options)));
      },
      async list(prefix, options) {
        throwIfAborted(options?.signal);
        if (prefix !== "")
          checkRecordKey(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix, "prefix");
        if (options?.after !== undefined) checkRecordKey(options.after, "after");
        return raceAbort(options?.signal, () => guarded(() => records.list(prefix, options)));
      },
      async remove(key, options) {
        throwIfAborted(options?.signal);
        checkRecordKey(key);
        requireWrite();
        await raceAbort(options?.signal, () => guarded(() => records.remove(key, options)));
      },
    });
  }
  const originals = backend.originals;
  if (originals) {
    originalStores.set(store, {
      async list(prefix, options) {
        throwIfAborted(options?.signal);
        checkOriginalKey(prefix, "prefix", true);
        return raceAbort(options?.signal, () => guarded(() => originals.list(prefix, options)));
      },
      async read(key, options) {
        throwIfAborted(options?.signal);
        checkOriginalKey(key, "key", false);
        return raceAbort(options?.signal, () => guarded(() => originals.read(key, options)));
      },
      async copy(key, identity, hash, options) {
        throwIfAborted(options?.signal);
        requireWrite();
        checkOriginalKey(key, "key", false);
        if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
          throw new StoreError("invalid_input", "A hash is 64 lowercase hex characters", {
            details: { hash },
          });
        }
        return raceAbort(options?.signal, () =>
          guarded(() => originals.copy(key, identity, hash, options)),
        );
      },
    });
  }
  if (observer) {
    observeStore(store, scheme, observer);
  }
  senders.set(store, (hash, open, size, signal, refresh) =>
    send(hash, () => verified(open(), hash, size, wrapBackend, signal), size, signal, refresh),
  );
  return store;
}

const SHARE_OPTION_KEYS = new Set([
  "expiresInS",
  "signal",
  "contentType",
  "fileName",
  "disposition",
]);
const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const QUOTED = '"(?:[\\t\\x20\\x21\\x23-\\x5B\\x5D-\\x7E]|\\\\[\\t\\x20-\\x7E])*"';
const MEDIA_TYPE = new RegExp(
  `^${TOKEN}/${TOKEN}(?:[ \\t]*;[ \\t]*${TOKEN}=(?:${TOKEN}|${QUOTED}))*$`,
);

/** The Content-Disposition value for a link: the type, and a file name as an ASCII fallback plus an RFC 8187 form. */
export function contentDispositionFor(
  disposition: ShareDisposition | undefined,
  fileName?: string,
): string {
  const type = disposition ?? "attachment";
  if (fileName === undefined) return type;
  let fallback = "";
  for (const char of fileName) {
    const code = char.codePointAt(0) as number;
    fallback +=
      code < 0x20 || code > 0x7e || char === '"' || char === "\\" || char === "%" ? "_" : char;
  }
  const ext = encodeURIComponent(fileName).replace(
    /[!'()*]/g,
    (c) => `%${(c.codePointAt(0) as number).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${fallback}"; filename*=UTF-8''${ext}`;
}

function checkShareResponseOptions(
  options: ShareOptions,
  supported: boolean,
): Pick<BackendShareOptions, "contentType" | "fileName" | "disposition" | "contentDisposition"> {
  const bad = (option: string, message: string) =>
    new StoreError("invalid_input", message, { details: { operation: "share", option } });
  for (const key of Object.keys(options)) {
    if (!SHARE_OPTION_KEYS.has(key)) throw bad(key, `share takes no option ${key}`);
  }
  const { contentType, fileName, disposition } = options;
  if (
    contentType !== undefined &&
    (typeof contentType !== "string" || !MEDIA_TYPE.test(contentType))
  ) {
    throw bad("contentType", "share takes contentType, a media type such as image/png");
  }
  if (
    fileName !== undefined &&
    (typeof fileName !== "string" || fileName === "" || !fileName.isWellFormed())
  ) {
    throw bad("fileName", "share takes fileName, a non-empty well-formed string");
  }
  if (disposition !== undefined && disposition !== "inline" && disposition !== "attachment") {
    throw bad("disposition", 'share takes disposition "inline" or "attachment"');
  }
  const given = (["contentType", "fileName", "disposition"] as const).filter(
    (key) => options[key] !== undefined,
  );
  if (given.length === 0) return {};
  if (!supported) {
    throw new StoreError("unsupported", `this store cannot set ${given[0]} on a shared link`, {
      details: { operation: "share", option: given[0] },
    });
  }
  return {
    ...(contentType === undefined ? {} : { contentType }),
    ...(fileName === undefined ? {} : { fileName }),
    ...(disposition === undefined ? {} : { disposition }),
    ...(fileName === undefined && disposition === undefined
      ? {}
      : { contentDisposition: contentDispositionFor(disposition, fileName) }),
  };
}

/** Opens stores by URI through registered adapters; credential sources are asked in registration order. */
export class StoreRegistry {
  readonly #adapters = new Map<string, StoreAdapter>();
  readonly #sources: CredentialSource[] = [];
  readonly #fetch: typeof fetch;
  readonly #idleTimeoutMs: number;
  readonly #maxGetBytes: number | undefined;
  readonly #observer: StoreObserver | undefined;

  constructor(options: StoreRegistryOptions = {}) {
    this.#observer = checkObserver(options.observer);
    this.#maxGetBytes = checkMaxGetBytes(options.maxGetBytes);
    this.#idleTimeoutMs = checkIdleTimeout(options.idleTimeoutMs);
    this.#fetch = withIdleTimeout(
      options.fetch ?? ((input, init) => fetch(input, init)),
      this.#idleTimeoutMs,
    );
    if (options.builtIns ?? true) {
      for (const adapter of platform.adapters()) this.registerAdapter(adapter);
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
    } catch {
      // What cannot be parsed may hold a key or password anywhere, and the URL error repeats all of it.
      const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(uri)?.[1]?.toLowerCase();
      throw new StoreError(
        "invalid_input",
        "The store URI cannot be parsed; percent-encode special characters in each of its parts",
        scheme === undefined ? {} : { details: { scheme } },
      );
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
      idleTimeoutMs: this.#idleTimeoutMs,
      ...(this.#maxGetBytes === undefined ? {} : { maxGetBytes: this.#maxGetBytes }),
    };
    let backend: StoreBackend;
    try {
      backend = await adapter.open(url, context);
    } catch (error) {
      throw wrapBackend(error);
    }
    return wrapBackendAsStore(url, backend, learned, this.#maxGetBytes, this.#observer);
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

/** Opens a store by URI with the built-in adapters plus the ones given; needs no server. */
export async function openBlobStore(
  uri: string,
  options: OpenBlobStoreOptions = {},
): Promise<BlobStore> {
  const registry = new StoreRegistry({
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.maxGetBytes === undefined ? {} : { maxGetBytes: options.maxGetBytes }),
    ...(options.observer === undefined ? {} : { observer: options.observer }),
  });
  for (const adapter of options.adapters ?? []) registry.registerAdapter(adapter);
  for (const source of options.credentialSources ?? []) registry.registerCredentialSource(source);
  return registry.open(uri);
}
