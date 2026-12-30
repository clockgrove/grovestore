import { createHash } from "node:crypto";
import { type BulkWorkOptions, runMany } from "./blob-store-bulk.ts";
import {
  type BlobStore,
  type CallOptions,
  type FileRecords,
  INSPECT,
  markerSweep,
  type Original,
  originalsOf,
  parseHash,
  type PreparedRemoval,
  removalMarker,
  removalPreparerOf,
  type PutSource,
  type PutSourceOptions,
  type ReadOptions,
  type RemoveCondition,
  recordsOf,
  StoreError,
  type StoreEntry,
  type WriteIdentity,
} from "./blob-store-core.ts";
import { putGzip, readGzip } from "./blob-store-gzip.ts";
import { checkedInputs } from "./blob-store-inputs.ts";
import {
  checkZipPath,
  DEFAULT_ZIP_LIMITS,
  openZipEntry,
  readZipDirectory,
  type ZipSourceEntry,
  writeZip,
} from "./blob-store-zip.ts";
import type { BulkInputs } from "./blob-store-bulk.ts";
import {
  contentClaim,
  FOUND_TYPE,
  type FoundType,
  RULES_CHECKED,
  rulesOf,
} from "./blob-store-rules.ts";
import {
  checkLength,
  checkName,
  decode,
  globOf,
  invalid,
  listingPrefixes,
  MAX_NAME_LENGTH,
  NAME_KEY,
} from "./blob-store-files-names.ts";

/** A stored file as its record tells it. */
export interface FileEntry {
  /** Names the entry: pass it to get, remove, erase and `replaces`. */
  id: string;
  name?: string;
  hash: string;
  size: number;
  contentType?: string;
  metadata?: Record<string, string>;
  expiresAt?: Date;
  storedAt: Date;
  /** Set when the stored blob is gzip: `hash` and `size` are those of the gzip, the original's are below. */
  encoding?: "gzip";
  originalHash?: string;
  originalSize?: number;
}

/** What a hash marker tells without reading the entry. */
export interface FileRef {
  id: string;
  name?: string;
  hash: string;
  expiresAt?: Date;
}

export interface FilePutOptions extends Omit<PutSourceOptions, "refresh"> {
  /** A name of up to 900 encoded characters, fewer where the store's keys or paths are short (s3, az and gs with a long prefix, file in a deeply nested folder); parts are separated by "/". Storing a name again adds an entry. */
  name?: string;
  contentType?: string;
  metadata?: Record<string, string>;
  /** After this time a sweep reports the entry expired. */
  expiresAt?: Date;
  /** The id of an entry to remove once the new one is stored. */
  replaces?: string;
  /** Gzip the content and keep the gzip only when it is smaller than the content. */
  compress?: boolean;
}

export type FileQuery = { prefix: string } | { pattern: string };

export interface EraseOptions extends CallOptions {
  /** A blob written within this many milliseconds is kept; default 86_400_000. 0 skips the age check but still guards against a changed write. */
  keepWrittenWithinMs?: number;
}

export interface SweepOptions extends CallOptions {
  /** Remove what is reported; default false, report only. */
  delete?: boolean;
  /** Hashes never reported unused. */
  keep?: ReadonlySet<string> | ((hash: string) => boolean | Promise<boolean>);
  /** A blob written within this many milliseconds is never reported unused; default 86_400_000. */
  keepWrittenWithinMs?: number;
  /** Read the entry of each unexpired marker older than `keepWrittenWithinMs` and report markers with none; default false. Costs one read per such marker. */
  checkMarkers?: boolean;
  /** Lowest hash to visit (a hex prefix is fine). */
  from?: string;
  /** First hash not visited (a hex prefix is fine). */
  before?: string;
  /** A full hash: resume after it, normally the hash of the last finding. */
  after?: string;
}

export type SweepFinding =
  | { kind: "expired"; hash: string; entry: FileRef; deleted: boolean }
  | { kind: "orphan"; hash: string; entry: FileRef; deleted: boolean }
  | {
      kind: "unused";
      hash: string;
      size?: number;
      writtenAt: Date;
      removalMarker?: true;
      deleted: boolean;
    };

export interface ImportOptions extends CallOptions {
  /** Brings in the originals whose key starts with this, from the root of the store's bucket, container or folder; "" takes them all. */
  prefix: string;
  /** Report what would be done and write nothing; default false. */
  dryRun?: boolean;
  /** How many originals are worked on at once; default DEFAULT_BULK_CONCURRENCY (8). */
  concurrency?: number;
}

export type ImportFinding =
  | { kind: "planned"; key: string; size: number }
  | { kind: "imported"; key: string; entry: FileEntry }
  | { kind: "skipped"; key: string; id: string }
  | { kind: "changed"; key: string }
  | { kind: "failed"; key: string; error: StoreError };

export interface EraseResult {
  removed: boolean;
  fileDeleted: boolean;
}

export type ZipItem = string | { name: string; path?: string } | { hash: string; path?: string };

export interface ZipOptions extends CallOptions {}

export interface UnzipOptions extends CallOptions {
  /** Put before each name in the archive. */
  prefix?: string;
  /** At most this many entries in the ZIP's directory, folder entries included; default 10000. */
  maxEntries?: number;
  /** At most this many unpacked bytes in all; default 1 GiB. */
  maxBytes?: number;
  /** Gzip each file as `put` does with `compress`. */
  compress?: boolean;
  /** Where a file is spooled while it is stored. */
  tempDir?: string;
}

export interface FileStore {
  put(source: PutSource, options?: FilePutOptions): Promise<FileEntry>;
  get(id: string, options?: CallOptions): Promise<FileEntry>;
  /** The original bytes of a file, decompressed and checked against the hash of the original. */
  read(id: string | FileEntry, options?: ReadOptions): Promise<ReadableStream<Uint8Array>>;
  latest(name: string, options?: CallOptions): Promise<FileEntry | undefined>;
  byName(name: string, options?: CallOptions): AsyncIterable<FileEntry>;
  find(query: FileQuery, options?: CallOptions): AsyncIterable<FileEntry>;
  withHash(hash: string, options?: CallOptions): AsyncIterable<FileRef>;
  remove(id: string, options?: CallOptions): Promise<boolean>;
  removeName(name: string, options?: CallOptions): Promise<number>;
  erase(id: string, options?: EraseOptions): Promise<EraseResult>;
  sweep(options?: SweepOptions): AsyncIterable<SweepFinding>;
  /** Brings in the objects beside the store's own as entries named after their keys, copying inside the store where it can; the originals are never changed. */
  importOriginals(options: ImportOptions): AsyncIterable<ImportFinding>;
  /** Streams the named files (latest entry each, unpacked) and blobs by hash as one ZIP; items are opened one at a time. */
  zip(items: BulkInputs<ZipItem>, options?: ZipOptions): ReadableStream<Uint8Array>;
  /** Stores each file of a ZIP under its path. The whole directory is checked first; files stored before a later failure stay. */
  unzip(source: Blob | Uint8Array | ArrayBuffer, options?: UnzipOptions): Promise<FileEntry[]>;
}

function zipFilePath(path: unknown): string {
  checkZipPath(path, "file");
  checkName(path);
  return path;
}

function positive(value: unknown, what: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1))
    throw invalid(`${what} is a positive integer`, "invalid");
}

export const TID = /^[0-9a-z]{9}-[0-9a-z]{16}$/;
const HEX_BOUND = /^[0-9a-f]{0,64}$/;
const DAY_MS = 86_400_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

interface ParsedId {
  id: string;
  tid: string;
  name?: string;
  encoded?: string;
}

function parseId(id: unknown): ParsedId {
  const bad = () => invalid("Not an id of a stored file", "not_an_id");
  if (typeof id !== "string") throw bad();
  const tid = id.slice(0, 26);
  if (!TID.test(tid)) throw bad();
  if (id.length === 26) return { id, tid };
  if (id[26] !== "/") throw bad();
  const encoded = id.slice(27);
  const name = decode(encoded);
  if (name === undefined) throw bad();
  return { id, tid, name, encoded };
}

let lastTick = 0;

/** Ticks never repeat inside one process, so entries put one after another list newest first. */
function newTid(): string {
  lastTick = Math.max(Date.now(), lastTick + 1);
  const random = crypto.getRandomValues(new Uint8Array(16));
  let tail = "";
  // 32 divides 256, so each base-32 digit is uniform; the digits still match [0-9a-z].
  for (const byte of random) tail += (byte & 31).toString(32);
  return `${(36 ** 9 - 1 - lastTick).toString(36).padStart(9, "0")}-${tail}`;
}

const tidTime = (id: string): number => 36 ** 9 - 1 - Number.parseInt(id.slice(0, 9), 36);

const entryKey = ({ tid, encoded }: ParsedId): string =>
  encoded === undefined ? `unnamed/${tid}` : `names/${encoded}/@/${tid}`;

const NO_EXPIRY = "zzzzzzzzz";
const EXPIRY_RADIX = 36;
const EXPIRY_LIMIT = Number.parseInt(NO_EXPIRY, EXPIRY_RADIX);

function encodeExpiry(expiresAt: Date | undefined): string {
  if (expiresAt === undefined) return NO_EXPIRY;
  const ms = expiresAt instanceof Date ? expiresAt.getTime() : Number.NaN;
  if (!Number.isSafeInteger(ms) || ms < 0 || ms >= EXPIRY_LIMIT)
    throw invalid("expiresAt is a valid Date within the marker range", "invalid");
  return ms.toString(EXPIRY_RADIX).padStart(NO_EXPIRY.length, "0");
}

function decodeExpiry(field: string): { expiresAt?: Date } | undefined {
  if (field === NO_EXPIRY) return {};
  if (field.length !== NO_EXPIRY.length || !/^[0-9a-z]+$/.test(field)) return undefined;
  return { expiresAt: new Date(Number.parseInt(field, EXPIRY_RADIX)) };
}

export const markerKey = (hash: string, expiresAt: Date | undefined, id: string): string =>
  `hashes/${hash}/${encodeExpiry(expiresAt)}/${id}`;

interface Marker {
  hash: string;
  expiresAt?: Date;
  id: string;
  key: string;
}

export function parseMarker(key: string): Marker | undefined {
  const match = /^hashes\/([0-9a-f]{64})\/([^/]+)\/(.+)$/.exec(key);
  if (!match) return undefined;
  const expiry = decodeExpiry(match[2] as string);
  if (!expiry) return undefined;
  try {
    parseId(match[3]);
  } catch {
    return undefined;
  }
  return { hash: match[1] as string, ...expiry, id: match[3] as string, key };
}

function refOf(marker: Marker): FileRef {
  const { name } = parseId(marker.id);
  const ref: FileRef = { id: marker.id, hash: marker.hash };
  if (name !== undefined) ref.name = name;
  if (marker.expiresAt !== undefined) ref.expiresAt = marker.expiresAt;
  return ref;
}

function checkPutOptions(options: FilePutOptions): void {
  const { contentType, metadata, expiresAt, compress } = options;
  if (compress !== undefined && typeof compress !== "boolean")
    throw invalid("compress is a boolean", "invalid");
  if (contentType !== undefined && (typeof contentType !== "string" || contentType === ""))
    throw invalid("contentType is a non-empty string", "invalid");
  if (metadata !== undefined) {
    const ok =
      metadata !== null &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      Object.values(metadata).every((value) => typeof value === "string");
    if (!ok) throw invalid("metadata maps strings to strings", "invalid");
  }
  encodeExpiry(expiresAt);
}

function knownSize(source: PutSource): number | undefined {
  if (typeof source === "string") return encoder.encode(source).length;
  if (source instanceof Uint8Array) return source.length;
  if (source instanceof ArrayBuffer) return source.byteLength;
  if (typeof Blob !== "undefined" && source instanceof Blob) return source.size;
  return undefined;
}

export function entryFrom(bytes: Uint8Array): FileEntry {
  const raw = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
  const entry: FileEntry = {
    id: raw.id as string,
    hash: raw.hash as string,
    size: raw.size as number,
    storedAt: new Date(raw.storedAt as string),
  };
  if (raw.name !== undefined) entry.name = raw.name as string;
  if (raw.contentType !== undefined) entry.contentType = raw.contentType as string;
  if (raw.metadata !== undefined) entry.metadata = raw.metadata as Record<string, string>;
  if (raw.expiresAt !== undefined) entry.expiresAt = new Date(raw.expiresAt as string);
  if (raw.encoding === "gzip") {
    entry.encoding = "gzip";
    entry.originalHash = raw.originalHash as string;
    entry.originalSize = raw.originalSize as number;
  }
  return entry;
}

/** The 64-hex hash just below a bound padded with zeros: a listing after it starts at the bound; none when the bound is all zeros. */
function justBelow(bound: string): string | undefined {
  const low = BigInt(`0x${bound.padEnd(64, "0")}`);
  return low === 0n ? undefined : (low - 1n).toString(16).padStart(64, "0");
}

const READ_CONCURRENCY = 8;

// A deleting sweep may already have passed this hash's markers. Make the blob
// current on the write itself, or renew it before linking bytes already held.
export const entryWriteOptions = { refresh: true } as const;

export async function publishEntry(
  records: FileRecords,
  entry: Pick<FileEntry, "id" | "hash" | "size" | "expiresAt">,
  key: string,
  body: Uint8Array,
  blob: "written" | "held" | { restore: () => Promise<void> },
  signal?: AbortSignal,
  between?: (id: string) => Promise<void>,
): Promise<void> {
  const { hash, size, expiresAt, id } = entry;
  if (blob !== "written") {
    try {
      await records.refreshBlob(hash, size, signal);
    } catch (error) {
      if (
        blob === "held" ||
        !(error instanceof StoreError) ||
        (error.kind !== "not_found" && error.kind !== "hash_mismatch")
      )
        throw error;
      await blob.restore();
    }
  }
  signal?.throwIfAborted();
  await records.put(markerKey(hash, expiresAt, id), new Uint8Array(0), { signal });
  // A failed or aborted write may still land, so the marker stays for a checkMarkers sweep.
  signal?.throwIfAborted();
  await between?.(id);
  await records.put(key, body, { signal });
}

/** Opens named files over a store whose backend keeps records. */
export function openFiles(store: BlobStore): FileStore {
  const records = () => {
    const found = recordsOf(store);
    if (!found)
      throw new StoreError("unsupported", "This store keeps no records", {
        details: { operation: "files" },
      });
    return found;
  };

  async function* keysUnder(
    prefix: string,
    options: CallOptions & { after?: string } = {},
  ): AsyncGenerator<string> {
    const rec = records();
    let cursor: string | undefined;
    let first = true;
    do {
      options.signal?.throwIfAborted();
      const page = await rec.list(prefix, {
        signal: options.signal,
        ...(cursor !== undefined
          ? { cursor }
          : first && options.after
            ? { after: options.after }
            : {}),
      });
      first = false;
      yield* page.keys;
      cursor = page.cursor;
    } while (cursor !== undefined);
  }

  const readEntry = async (key: string, options?: CallOptions): Promise<FileEntry | undefined> => {
    const bytes = await records().get(key, options);
    return bytes === undefined ? undefined : entryFrom(bytes);
  };

  async function* readAll(
    keys: AsyncIterable<string>,
    options?: CallOptions,
  ): AsyncGenerator<FileEntry> {
    const iterator = keys[Symbol.asyncIterator]();
    const pending: Promise<FileEntry | undefined>[] = [];
    let exhausted = false;
    try {
      for (;;) {
        options?.signal?.throwIfAborted();
        while (!exhausted && pending.length < READ_CONCURRENCY) {
          const next = await iterator.next();
          if (next.done) {
            exhausted = true;
            break;
          }
          const read = readEntry(next.value, options);
          read.catch(() => {});
          pending.push(read);
        }
        const head = pending.shift();
        if (!head) return;
        const entry = await head;
        if (entry) yield entry;
      }
    } finally {
      await iterator.return?.();
    }
  }

  interface Removal {
    hash: string;
    journal: string;
    condition?: RemoveCondition;
  }

  async function immediateCondition(
    hash: string,
    options?: CallOptions,
  ): Promise<RemoveCondition | undefined> {
    const rec = records();
    try {
      if (rec.writeIdentity) {
        const identity = await rec.writeIdentity(hash, options);
        return identity && { unchangedSince: identity };
      }
      if (store.listEntries) {
        for await (const entry of store.listEntries({ signal: options?.signal })) {
          if (entry.hash === hash) return { unchangedSince: entry.identity };
        }
        return undefined;
      }
      const { modifiedAt } = await store.stat(hash, options);
      return { notWrittenAfter: modifiedAt ?? Number.MAX_VALUE };
    } catch (error) {
      if (error instanceof StoreError && error.kind === "not_found") return undefined;
      throw error;
    }
  }

  /** Removes the entry and its marker after journaling them; the caller removes the journal last. A journal left by an interrupted removal lets a repeat finish it. */
  async function removeEntry(
    parsed: ParsedId,
    options?: CallOptions,
    immediate = false,
  ): Promise<Removal | undefined> {
    const key = entryKey(parsed);
    const journal = `removing/${key}`;
    const entry = await readEntry(key, options);
    let hash: string;
    let expiresAt: Date | undefined;
    if (entry) {
      ({ hash, expiresAt } = entry);
    } else {
      const bytes = await records().get(journal, options);
      if (bytes === undefined) return undefined;
      const raw = JSON.parse(decoder.decode(bytes)) as {
        id: string;
        hash: string;
        expiresAt?: string;
      };
      if (raw.id !== parsed.id) return undefined;
      hash = raw.hash;
      expiresAt = raw.expiresAt === undefined ? undefined : new Date(raw.expiresAt);
    }
    // Capture the write before even the journal put can race a rewrite.
    const condition =
      immediate && store.removeIf ? await immediateCondition(hash, options) : undefined;
    if (entry) {
      const body = encoder.encode(
        JSON.stringify({ id: entry.id, hash, expiresAt: expiresAt?.toISOString() }),
      );
      await records().put(journal, body, options);
    }
    await records().remove(key, options);
    await records().remove(markerKey(hash, expiresAt, parsed.id), options);
    return { hash, journal, condition };
  }

  async function* markersOf(
    start: string | undefined,
    before: string | undefined,
    options: CallOptions,
  ): AsyncGenerator<Marker> {
    for await (const key of keysUnder("hashes/", { signal: options.signal, after: start })) {
      const marker = parseMarker(key);
      if (!marker) continue;
      if (before !== undefined && marker.hash >= before) return;
      yield marker;
    }
  }

  async function* blobsOf(
    after: string | undefined,
    before: string | undefined,
    options: CallOptions,
  ): AsyncGenerator<StoreEntry> {
    if (!store.listEntries)
      throw new StoreError("unsupported", "This store cannot list blobs with their write times", {
        details: { operation: "list" },
      });
    let yielded = false;
    let last = "";
    // A sweep walks blobs and markers side by side: a blob out of order would look unused.
    const checkOrder = (hash: string) => {
      if (hash <= last)
        throw new StoreError("unavailable", "The store did not list its blobs in ascending order", {
          details: { operation: "list", reason: "order" },
        });
      last = hash;
    };
    try {
      for await (const entry of store.listEntries(markerSweep({ signal: options.signal, after }))) {
        yielded = true;
        checkOrder(entry.hash);
        if (before !== undefined && entry.hash >= before) return;
        yield entry;
      }
      return;
    } catch (error) {
      if (
        !(
          after !== undefined &&
          !yielded &&
          error instanceof StoreError &&
          error.kind === "unsupported"
        )
      )
        throw error;
    }
    for await (const entry of store.listEntries(markerSweep({ signal: options.signal }))) {
      checkOrder(entry.hash);
      if (before !== undefined && entry.hash >= before) return;
      yield entry;
    }
  }

  // Checked before the blob is stored: the marker is the longest key an entry writes. A store
  // that writes a temporary sibling first needs room for it when the name's last part is shorter.
  // Takes the name checked without a length limit and returns it encoded within this store's limit.
  const checkRoom = (
    checked: string | undefined,
    expiresAt: Date | undefined,
  ): string | undefined => {
    if (checked === undefined) return undefined;
    const { maxKeyLength: room, tempPartLength = 0 } = records();
    const overhead = markerKey("0".repeat(64), expiresAt, `${"0".repeat(26)}/`).length;
    const lastPart = checked.slice(checked.lastIndexOf("/") + 1).length;
    const limit =
      room === undefined
        ? MAX_NAME_LENGTH
        : Math.max(
            0,
            Math.min(MAX_NAME_LENGTH, room - overhead - Math.max(0, tempPartLength - lastPart)),
          );
    return checkLength(checked, limit);
  };

  /** Writes the marker, then whatever `between` writes, then the entry; a crash between them never leaves an entry without its marker. */
  async function writeEntry(
    hash: string,
    size: number,
    fields: {
      name?: string;
      encoded?: string;
      contentType?: string;
      metadata?: Record<string, string>;
      expiresAt?: Date;
      encoding?: "gzip";
      originalHash?: string;
      originalSize?: number;
      signal?: AbortSignal;
    },
    blob: "written" | "held",
    old?: ParsedId,
    between?: (id: string) => Promise<void>,
  ): Promise<FileEntry> {
    const { name, encoded, contentType, metadata, expiresAt, signal } = fields;
    const { encoding, originalHash, originalSize } = fields;
    const tid = newTid();
    const id = encoded === undefined ? tid : `${tid}/${encoded}`;
    const parsed: ParsedId = { id, tid, name, encoded };
    const entry: FileEntry = { id, hash, size, storedAt: new Date() };
    if (encoding) {
      entry.encoding = encoding;
      entry.originalHash = originalHash;
      entry.originalSize = originalSize;
    }
    if (name !== undefined) entry.name = name;
    if (contentType !== undefined) entry.contentType = contentType;
    if (metadata !== undefined) entry.metadata = { ...metadata };
    if (expiresAt !== undefined) entry.expiresAt = new Date(expiresAt.getTime());
    const body = encoder.encode(
      JSON.stringify({
        ...entry,
        expiresAt: entry.expiresAt?.toISOString(),
        storedAt: entry.storedAt.toISOString(),
      }),
    );
    await publishEntry(records(), entry, entryKey(parsed), body, blob, signal, between);
    if (old) {
      const removal = await removeEntry(old, { signal });
      if (removal) await records().remove(removal.journal, { signal });
    }
    return entry;
  }

  const sameOriginal = (a: WriteIdentity, b: WriteIdentity): boolean =>
    a.generation !== undefined && b.generation !== undefined
      ? a.generation === b.generation
      : a.etag !== undefined && b.etag !== undefined
        ? a.etag === b.etag
        : a.modifiedAt === b.modifiedAt;

  async function* importFindings(options: ImportOptions): AsyncGenerator<ImportFinding> {
    const rec = records();
    const found = originalsOf(store);
    if (!found)
      throw new StoreError("unsupported", "This store cannot bring in objects beside its own", {
        details: { operation: "files" },
      });
    const originals = found;
    const { prefix, dryRun = false, signal } = options;
    if (typeof prefix !== "string" || !prefix.isWellFormed() || prefix.includes("\0"))
      throw invalid("A prefix is a string", "invalid");
    if (typeof dryRun !== "boolean") throw invalid("dryRun is a boolean", "invalid");

    async function* listed(): AsyncGenerator<Original> {
      let cursor: string | undefined;
      do {
        signal?.throwIfAborted();
        const page = await originals.list(prefix, { cursor, signal });
        yield* page.items;
        cursor = page.cursor;
      } while (cursor !== undefined);
    }

    const work = async (
      original: Original,
      { signal: callSignal }: BulkWorkOptions,
    ): Promise<ImportFinding> => {
      const { key } = original;
      const encoded = checkPutName({ name: key }) as string;
      const recordKey = `imports/${encoded}`;
      const done = await rec.get(recordKey, { signal: callSignal });
      if (done) {
        const seen = JSON.parse(decoder.decode(done)) as { identity: WriteIdentity; id: string };
        if (sameOriginal(seen.identity, original.identity)) {
          const parsed = parseId(seen.id);
          if (await rec.get(entryKey(parsed), { signal: callSignal }))
            return { kind: "skipped", key, id: seen.id };
        }
      }
      if (dryRun) return { kind: "planned", key, size: original.size };
      const read = await originals.read(key, { signal: callSignal });
      const sha = createHash("sha256");
      let size = 0;
      const reader = read.stream.getReader();
      try {
        for (;;) {
          const { done: finished, value } = await reader.read();
          if (finished) break;
          sha.update(value);
          size += value.length;
        }
      } catch (error) {
        if (callSignal.aborted || error instanceof StoreError) throw error;
        throw new StoreError("unavailable", "The original could not be read", {
          details: { key },
          cause: error,
        });
      } finally {
        reader.releaseLock();
      }
      const hash = sha.digest("hex");
      if ((await originals.copy(key, read.identity, hash, { signal: callSignal })) === "changed")
        return { kind: "changed", key };
      const entry = await writeEntry(
        hash,
        size,
        {
          name: decode(encoded),
          encoded,
          contentType: read.contentType,
          metadata: read.metadata,
          signal: callSignal,
        },
        "written",
        undefined,
        async (id) => {
          const record = encoder.encode(JSON.stringify({ identity: read.identity, hash, id }));
          await rec.put(recordKey, record, { signal: callSignal });
        },
      );
      return { kind: "imported", key, entry };
    };

    for await (const result of runMany(listed(), work, {
      concurrency: options.concurrency,
      signal,
    })) {
      if (result.ok) yield result.value;
      else yield { kind: "failed", key: result.input.key, error: result.error };
    }
  }

  function checkPutName(options: FilePutOptions): string | undefined {
    records();
    const { name, expiresAt } = options;
    // A malformed name fails before the options; its length depends on the store and expiry.
    const checked = name === undefined ? undefined : checkName(name, null);
    checkPutOptions(options);
    const encoded = checkRoom(checked, expiresAt);
    if (name !== undefined) rulesOf(store)?.checkClaim({ name });
    return encoded;
  }

  const files: FileStore = {
    async put(source, options = {}) {
      const { name, contentType, metadata, expiresAt, replaces, compress, signal, ...rest } =
        options;
      const encoded = checkPutName(options);
      const old = replaces === undefined ? undefined : parseId(replaces);
      let hash: string;
      let size: number;
      let packed: Awaited<ReturnType<typeof putGzip>> | undefined;
      const found: FoundType = {};
      const rules = rulesOf(store);
      const write = { ...rest, signal, ...entryWriteOptions };
      if (compress) {
        // The rules judge the claim and the original bytes; the gzip they become is then stored unchecked.
        const claim = contentClaim(contentType, name);
        packed = await putGzip(
          store,
          source,
          rules
            ? {
                ...write,
                putOptions: { [RULES_CHECKED]: true },
                [INSPECT]: rules.inspector(claim, found),
              }
            : write,
        );
        hash = packed.hash;
        size = packed.size;
      } else {
        hash = await store.put(
          source,
          rules
            ? ({
                ...write,
                contentType,
                name,
                [FOUND_TYPE]: found,
              } as PutSourceOptions)
            : write,
        );
        size = knownSize(source) ?? (await store.stat(hash, { signal })).size;
      }
      return writeEntry(
        hash,
        size,
        {
          name,
          encoded,
          contentType: contentType ?? found.type,
          metadata,
          expiresAt,
          ...(packed?.encoding
            ? {
                encoding: packed.encoding,
                originalHash: packed.originalHash,
                originalSize: packed.originalSize,
              }
            : {}),
          signal,
        },
        "written",
        old,
      );
    },

    importOriginals: (options) => importFindings(options),

    async get(id, options) {
      records();
      const parsed = parseId(id);
      const entry = await readEntry(entryKey(parsed), options);
      if (!entry) throw new StoreError("not_found", "No file has this id", { details: { id } });
      return entry;
    },

    async read(id, options) {
      let entry: FileEntry;
      if (typeof id === "string") {
        records();
        const found = await readEntry(entryKey(parseId(id)), options);
        if (!found) throw new StoreError("not_found", "No file has this id", { details: { id } });
        entry = found;
      } else entry = id;
      if (entry.encoding === undefined) return store.getStream(entry.hash, options);
      if (
        entry.encoding !== "gzip" ||
        typeof entry.originalHash !== "string" ||
        typeof entry.originalSize !== "number"
      )
        throw invalid("The entry names an encoding it cannot read", "invalid");
      return readGzip(
        store,
        { hash: entry.hash, originalHash: entry.originalHash, originalSize: entry.originalSize },
        options,
      );
    },

    async latest(name, options) {
      const encoded = checkName(name);
      for await (const key of keysUnder(`names/${encoded}/@/`, options)) {
        const entry = await readEntry(key, options);
        if (entry) return entry;
      }
      return undefined;
    },

    async *byName(name, options) {
      yield* readAll(keysUnder(`names/${checkName(name)}/@/`, options), options);
    },

    async *find(query, options) {
      let literal: string;
      let accept: (name: string) => boolean;
      if ("prefix" in query) {
        const prefix = query.prefix;
        if (typeof prefix !== "string" || !prefix.isWellFormed() || prefix.includes("\0"))
          throw invalid("A prefix is a string", "invalid");
        literal = prefix;
        accept = (name) => name.startsWith(prefix);
      } else {
        if (
          typeof query.pattern !== "string" ||
          !query.pattern.isWellFormed() ||
          query.pattern.includes("\0")
        )
          throw invalid("A pattern is a string", "invalid");
        const glob = globOf(query.pattern);
        literal = glob.literal;
        accept = glob.matches;
      }
      const matches = async function* () {
        for (const prefix of listingPrefixes(literal)) {
          for await (const key of keysUnder(`names/${prefix}`, options)) {
            const match = NAME_KEY.exec(key);
            const name = match ? decode(match[1] as string) : undefined;
            if (name !== undefined && accept(name)) yield key;
          }
        }
      };
      yield* readAll(matches(), options);
    },

    async *withHash(hash, options) {
      for await (const key of keysUnder(`hashes/${parseHash(hash)}/`, options)) {
        const marker = parseMarker(key);
        if (marker) yield refOf(marker);
      }
    },

    async remove(id, options) {
      records();
      const removal = await removeEntry(parseId(id), options);
      if (!removal) return false;
      await records().remove(removal.journal, options);
      return true;
    },

    async removeName(name, options) {
      let count = 0;
      const encoded = checkName(name);
      for await (const key of keysUnder(`names/${encoded}/@/`, options)) {
        const match = NAME_KEY.exec(key);
        if (!match) continue;
        const removal = await removeEntry(parseId(`${match[2]}/${match[1]}`), options);
        if (removal) {
          await records().remove(removal.journal, options);
          count++;
        }
      }
      const journals = `removing/names/${encoded}/@/`;
      for await (const key of keysUnder(journals, options)) {
        const tid = key.slice(journals.length);
        if (!TID.test(tid)) continue;
        const removal = await removeEntry(parseId(`${tid}/${encoded}`), options);
        if (removal) {
          await records().remove(removal.journal, options);
          count++;
        }
      }
      return count;
    },

    async erase(id, options) {
      records();
      const parsed = parseId(id);
      const keepMs = options?.keepWrittenWithinMs ?? DAY_MS;
      if (!Number.isFinite(keepMs) || keepMs < 0)
        throw invalid("keepWrittenWithinMs is a non-negative number", "invalid");
      const cutoff = Date.now() - keepMs;
      const removal = await removeEntry(parsed, options, keepMs === 0);
      if (!removal) return { removed: false, fileDeleted: false };
      let fileDeleted = false;
      let shared = false;
      for await (const key of keysUnder(`hashes/${removal.hash}/`, options)) {
        // A listing can still include an already removed marker.
        if (keepMs === 0 && (await records().get(key, options)) === undefined) continue;
        shared = true;
        break;
      }
      if (!shared) {
        options?.signal?.throwIfAborted();
        const condition = keepMs === 0 ? removal.condition : { notWrittenAfter: cutoff };
        if (store.removeIf && condition) {
          const result = await store.removeIf(removal.hash, condition, options);
          fileDeleted = result.status === "removed";
        }
      }
      await records().remove(removal.journal, options);
      return { removed: true, fileDeleted };
    },

    async *sweep(options = {}) {
      const { signal, from, before, after } = options;
      const keepMs = options.keepWrittenWithinMs ?? DAY_MS;
      if (!Number.isFinite(keepMs) || keepMs < 0)
        throw invalid("keepWrittenWithinMs is a non-negative number", "invalid");
      for (const bound of [from, before])
        if (bound !== undefined && !HEX_BOUND.test(bound))
          throw invalid("A bound is lowercase hex", "invalid");
      const resumeAfter = after === undefined ? undefined : parseHash(after);
      records();
      if (options.delete && !store.removeIf)
        throw new StoreError("unsupported", "This store cannot remove a blob only if it is old", {
          details: { operation: "remove" },
        });
      const now = Date.now();
      const cutoff = now - keepMs;
      const keep = options.keep;
      const kept = async (hash: string): Promise<boolean> =>
        keep === undefined ? false : typeof keep === "function" ? await keep(hash) : keep.has(hash);

      // A later page can invalidate the scan. Only hold candidates for destructive
      // sweeps on providers whose listings can be cut short.
      type Unused = Extract<SweepFinding, { kind: "unused" }>;
      type Candidate =
        | { kind: "removal"; finding: Unused; identity: WriteIdentity }
        | { kind: "expired" | "orphan"; marker: Marker }
        | Unused;
      const pending: Candidate[] | undefined =
        options.delete && /^(s3|r2|vercel-blob):/.test(store.uri) ? [] : undefined;
      const prepare = pending && removalPreparerOf(store);
      const finish = async (
        candidate: Candidate,
        remove?: PreparedRemoval,
      ): Promise<SweepFinding> => {
        signal?.throwIfAborted();
        if (candidate.kind === "removal") {
          const { finding, identity } = candidate;
          if (options.delete && store.removeIf) {
            const result = await store.removeIf(
              finding.hash,
              { unchangedSince: identity },
              markerSweep({ signal }),
            );
            finding.deleted = result.status === "removed";
          }
          return finding;
        }
        if (candidate.kind === "unused") {
          if (options.delete && store.removeIf) {
            const result = remove
              ? await remove(signal)
              : await store.removeIf(candidate.hash, { notWrittenAfter: cutoff }, { signal });
            candidate.deleted = result.status === "removed";
          }
          return candidate;
        }
        const { kind, marker } = candidate;
        if (options.delete) {
          if (kind === "expired") await records().remove(entryKey(parseId(marker.id)), { signal });
          await records().remove(marker.key, { signal });
        }
        return { kind, hash: marker.hash, entry: refOf(marker), deleted: options.delete === true };
      };

      const resume = resumeAfter !== undefined && (from === undefined || resumeAfter >= from);
      const lower = resume ? resumeAfter : from === undefined ? undefined : justBelow(from);
      const start = resume ? `hashes/${resumeAfter}/~` : from ? `hashes/${from}` : undefined;
      const blobs = blobsOf(lower, before, { signal });
      const markers = markersOf(start, before, { signal });
      let blob = await blobs.next();
      let marker = await markers.next();

      while (!blob.done || !marker.done) {
        signal?.throwIfAborted();
        const hash = (
          !blob.done && !marker.done
            ? blob.value.hash < marker.value.hash
              ? blob.value.hash
              : marker.value.hash
            : !blob.done
              ? blob.value.hash
              : (marker.value as Marker).hash
        ) as string;
        const group: Marker[] = [];
        while (!marker.done && marker.value.hash === hash) {
          group.push(marker.value);
          marker = await markers.next();
        }
        const held = !blob.done && blob.value.hash === hash ? blob.value : undefined;
        if (held) blob = await blobs.next();

        // A backend may ignore the start hint or only accept it on the first page.
        if (lower !== undefined && hash <= lower) continue;

        let live = 0;
        for (const item of group) {
          if (item.expiresAt !== undefined && item.expiresAt.getTime() < now) {
            const candidate = { kind: "expired", marker: item } as const;
            if (pending) pending.push(candidate);
            else yield await finish(candidate);
            continue;
          }
          if (options.checkMarkers && tidTime(item.id) <= cutoff) {
            const parsed = parseId(item.id);
            if ((await records().get(entryKey(parsed), { signal })) === undefined) {
              const candidate = { kind: "orphan", marker: item } as const;
              if (pending) pending.push(candidate);
              else yield await finish(candidate);
              continue;
            }
          }
          live++;
        }
        if (held && live === 0 && held.identity.modifiedAt <= cutoff && !(await kept(hash))) {
          const finding: SweepFinding = {
            kind: "unused",
            hash,
            writtenAt: new Date(held.identity.modifiedAt),
            deleted: false,
          };
          if (held.size !== undefined) finding.size = held.size;
          let candidate: Candidate = finding;
          if (removalMarker in held) {
            finding.removalMarker = true;
            candidate = { kind: "removal", finding, identity: held.identity };
          }
          if (pending) pending.push(candidate);
          else yield await finish(candidate);
        }
      }
      if (pending) {
        const removals = new Map<Candidate, PreparedRemoval>();
        if (prepare) {
          for (const candidate of pending) {
            if (candidate.kind === "unused")
              removals.set(
                candidate,
                await prepare(candidate.hash, { notWrittenAfter: cutoff }, signal),
              );
          }
        }
        for (const candidate of pending) yield await finish(candidate, removals.get(candidate));
      }
    },

    zip(items, options = {}) {
      const list = checkedInputs(items);
      const { signal } = options;
      async function* entries(): AsyncGenerator<ZipSourceEntry> {
        for await (const item of list) {
          signal?.throwIfAborted();
          const spec = typeof item === "string" ? { name: item } : item;
          if (typeof spec !== "object" || spec === null)
            throw invalid("A ZIP item is a name or an object", "invalid");
          if ("hash" in spec && typeof spec.hash === "string") {
            const hash = parseHash(spec.hash);
            const path = zipFilePath(spec.path ?? hash);
            const stat = await store.stat(hash, { signal });
            yield {
              path,
              size: stat.size,
              ...(stat.modifiedAt !== undefined ? { modifiedAt: new Date(stat.modifiedAt) } : {}),
              open: (callSignal) => store.getStream(hash, { signal: callSignal ?? signal }),
            };
            continue;
          }
          const name = (spec as { name: string }).name;
          const path = zipFilePath((spec as { path?: string }).path ?? name);
          const entry = await files.latest(name, { signal });
          if (!entry)
            throw new StoreError("not_found", "No file has this name", { details: { name } });
          yield {
            path,
            size: entry.originalSize ?? entry.size,
            modifiedAt: entry.storedAt,
            open: (callSignal) => files.read(entry, { signal: callSignal ?? signal }),
          };
        }
      }
      return writeZip(entries(), { signal });
    },

    async unzip(source, options = {}) {
      const { prefix, maxEntries, maxBytes, compress, tempDir, signal } = options;
      positive(maxEntries, "maxEntries");
      positive(maxBytes, "maxBytes");
      if (prefix !== undefined && typeof prefix !== "string")
        throw invalid("prefix is a string", "invalid");
      const blob = source instanceof Blob ? source : new Blob([source as Uint8Array<ArrayBuffer>]);
      const limits = {
        maxEntries: maxEntries ?? DEFAULT_ZIP_LIMITS.maxEntries,
        maxBytes: maxBytes ?? DEFAULT_ZIP_LIMITS.maxBytes,
      };
      const directory = await readZipDirectory(blob, limits, signal);
      // Every name is checked before the first file is stored.
      for (const entry of directory) checkPutName({ name: (prefix ?? "") + entry.path });
      const budget = { remaining: limits.maxBytes };
      const stored: FileEntry[] = [];
      for (const entry of directory) {
        signal?.throwIfAborted();
        stored.push(
          await files.put(openZipEntry(blob, entry, budget, signal), {
            name: (prefix ?? "") + entry.path,
            compress,
            tempDir,
            signal,
          }),
        );
      }
      return stored;
    },
  };
  internals.set(files, {
    store,
    checkName(name) {
      checkPutName({ name });
    },
    async record(hash, size, options) {
      const encoded = checkPutName(options);
      const { name, contentType, signal } = options;
      return writeEntry(hash, size, { name, encoded, contentType, signal }, "held");
    },
  });
  return files;
}

/** What serveStore needs of a file store: its blob store, and a way to write an entry for a blob already stored and checked. */
export interface FilesInternals {
  store: BlobStore;
  /** Throws `invalid_input` when the name is malformed, too long or refused by the store's rules. */
  checkName(name: string): void;
  record(
    hash: string,
    size: number,
    options: { name?: string; contentType?: string; signal?: AbortSignal },
  ): Promise<FileEntry>;
}

const internals = new WeakMap<FileStore, FilesInternals>();

/** Internal: the hooks of a file store from openFiles; undefined for any other object. */
export function filesInternals(files: unknown): FilesInternals | undefined {
  return internals.get(files as FileStore);
}

/** Check the names encoded in the entry IDs a sync will write. */
export function checkEntryNames(store: BlobStore, ids: readonly string[]): void {
  const files = filesInternals(openFiles(store)) as FilesInternals;
  for (const id of ids) {
    const { name } = parseId(id);
    if (name !== undefined) files.checkName(name);
  }
}
