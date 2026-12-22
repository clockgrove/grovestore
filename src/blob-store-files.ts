import { createHash } from "node:crypto";
import { type BulkWorkOptions, runMany } from "./blob-store-bulk.ts";
import {
  type BlobStore,
  type CallOptions,
  type Original,
  originalsOf,
  parseHash,
  type PutSource,
  type PutSourceOptions,
  type RecordStore,
  recordsOf,
  StoreError,
  type StoreEntry,
  type WriteIdentity,
} from "./blob-store-core.ts";
import { checkName, decode, globOf, invalid, listingPrefixes } from "./blob-store-files-names.ts";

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
}

/** What a hash marker tells without reading the entry. */
export interface FileRef {
  id: string;
  name?: string;
  hash: string;
  expiresAt?: Date;
}

export interface FilePutOptions extends Omit<PutSourceOptions, "refresh"> {
  /** A name of up to 900 encoded characters, fewer where the store's keys are short (s3, az and gs with a long prefix); parts are separated by "/". Storing a name again adds an entry. */
  name?: string;
  contentType?: string;
  metadata?: Record<string, string>;
  /** After this time a sweep reports the entry expired. */
  expiresAt?: Date;
  /** The id of an entry to remove once the new one is stored. */
  replaces?: string;
}

export type FileQuery = { prefix: string } | { pattern: string };

export interface EraseOptions extends CallOptions {
  /** A blob written within this many milliseconds is kept; default 86_400_000. 0 deletes it at once. */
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
  | { kind: "unused"; hash: string; size?: number; writtenAt: Date; deleted: boolean };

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

export interface FileStore {
  put(source: PutSource, options?: FilePutOptions): Promise<FileEntry>;
  get(id: string, options?: CallOptions): Promise<FileEntry>;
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
}

const NO_EXPIRY = "zzzzzzzzz";
const TID = /^[0-9a-z]{9}-[0-9a-z]{16}$/;
const NAME_KEY = /^names\/(.+)\/@\/([0-9a-z]{9}-[0-9a-z]{16})$/;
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
  try {
    if (checkName(name) !== encoded) throw bad();
  } catch {
    throw bad();
  }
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

const expOf = (expiresAt: Date | undefined): string =>
  expiresAt === undefined ? NO_EXPIRY : expiresAt.getTime().toString(36).padStart(9, "0");

const markerKey = (hash: string, expiresAt: Date | undefined, id: string): string =>
  `hashes/${hash}/${expOf(expiresAt)}/${id}`;

interface Marker {
  hash: string;
  exp: string;
  id: string;
  key: string;
}

function parseMarker(key: string): Marker | undefined {
  const match = /^hashes\/([0-9a-f]{64})\/([0-9a-z]{9})\/(.+)$/.exec(key);
  if (!match) return undefined;
  try {
    parseId(match[3]);
  } catch {
    return undefined;
  }
  return { hash: match[1] as string, exp: match[2] as string, id: match[3] as string, key };
}

function refOf(marker: Marker): FileRef {
  const { name } = parseId(marker.id);
  const ref: FileRef = { id: marker.id, hash: marker.hash };
  if (name !== undefined) ref.name = name;
  if (marker.exp !== NO_EXPIRY) ref.expiresAt = new Date(Number.parseInt(marker.exp, 36));
  return ref;
}

function checkPutOptions(options: FilePutOptions): void {
  const { contentType, metadata, expiresAt } = options;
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
  if (expiresAt !== undefined) {
    const ms = expiresAt instanceof Date ? expiresAt.getTime() : Number.NaN;
    if (!Number.isSafeInteger(ms) || ms < 0 || ms >= 36 ** 9)
      throw invalid("expiresAt is a valid Date", "invalid");
  }
}

function knownSize(source: PutSource): number | undefined {
  if (typeof source === "string") return encoder.encode(source).length;
  if (source instanceof Uint8Array) return source.length;
  if (source instanceof ArrayBuffer) return source.byteLength;
  if (typeof Blob !== "undefined" && source instanceof Blob) return source.size;
  return undefined;
}

function entryFrom(bytes: Uint8Array): FileEntry {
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
  return entry;
}

/** The 64-hex hash just below a bound padded with zeros: a listing after it starts at the bound; none when the bound is all zeros. */
function justBelow(bound: string): string | undefined {
  const low = BigInt(`0x${bound.padEnd(64, "0")}`);
  return low === 0n ? undefined : (low - 1n).toString(16).padStart(64, "0");
}

const READ_CONCURRENCY = 8;

/** Opens named files over a store whose backend keeps records. */
export function openFiles(store: BlobStore): FileStore {
  const records = (): RecordStore => {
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
  }

  /** Removes the entry and its marker after journaling them; the caller removes the journal last. A journal left by an interrupted removal lets a repeat finish it. */
  async function removeEntry(
    parsed: ParsedId,
    options?: CallOptions,
  ): Promise<Removal | undefined> {
    const key = entryKey(parsed);
    const journal = `removing/${key}`;
    const entry = await readEntry(key, options);
    let hash: string;
    let expiresAt: Date | undefined;
    if (entry) {
      ({ hash, expiresAt } = entry);
      const body = encoder.encode(
        JSON.stringify({ id: entry.id, hash, expiresAt: expiresAt?.toISOString() }),
      );
      await records().put(journal, body, options);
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
    await records().remove(key, options);
    await records().remove(markerKey(hash, expiresAt, parsed.id), options);
    return { hash, journal };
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
    try {
      for await (const entry of store.listEntries({ signal: options.signal, after })) {
        yielded = true;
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
    for await (const entry of store.listEntries({ signal: options.signal })) {
      if (after !== undefined && entry.hash <= after) continue;
      if (before !== undefined && entry.hash >= before) return;
      yield entry;
    }
  }

  /** Writes the marker, then whatever `between` writes, then the entry; a crash between them never leaves an entry without its marker. */
  async function writeEntry(
    hash: string,
    size: number,
    encoded: string | undefined,
    fields: { contentType?: string; metadata?: Record<string, string>; expiresAt?: Date },
    signal: AbortSignal | undefined,
    between?: (id: string) => Promise<void>,
  ): Promise<{ entry: FileEntry }> {
    const name = encoded === undefined ? undefined : decode(encoded);
    const { contentType, metadata, expiresAt } = fields;
    const tid = newTid();
    const id = encoded === undefined ? tid : `${tid}/${encoded}`;
    const parsed: ParsedId = { id, tid, name, encoded };
    const entry: FileEntry = { id, hash, size, storedAt: new Date() };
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
    const marker = markerKey(hash, entry.expiresAt, id);
    signal?.throwIfAborted();
    await records().put(marker, new Uint8Array(0), { signal });
    // A failed or aborted write may still land, so the marker stays and a checkMarkers sweep removes it.
    signal?.throwIfAborted();
    await between?.(id);
    await records().put(entryKey(parsed), body, { signal });
    return { entry };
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
    const room = rec.maxKeyLength;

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
      const encoded = checkName(key);
      if (
        room !== undefined &&
        markerKey("0".repeat(64), undefined, `${"0".repeat(26)}/${encoded}`).length > room
      )
        throw invalid("The name is too long for this store's keys", "too_long");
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
      const { entry } = await writeEntry(
        hash,
        size,
        encoded,
        { contentType: read.contentType, metadata: read.metadata },
        callSignal,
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

  return {
    async put(source, options = {}) {
      const { name, contentType, metadata, expiresAt, replaces, signal, ...rest } = options;
      records();
      const encoded = name === undefined ? undefined : checkName(name);
      checkPutOptions(options);
      const room = records().maxKeyLength;
      // Checked before the blob is stored: the marker is the longest key an entry writes.
      if (
        encoded !== undefined &&
        room !== undefined &&
        markerKey("0".repeat(64), expiresAt, `${"0".repeat(26)}/${encoded}`).length > room
      )
        throw invalid("The name is too long for this store's keys", "too_long");
      const old = replaces === undefined ? undefined : parseId(replaces);
      const hash = await store.put(source, { ...rest, signal, refresh: true });
      const size = knownSize(source) ?? (await store.stat(hash, { signal })).size;
      const { entry } = await writeEntry(
        hash,
        size,
        encoded,
        { contentType, metadata, expiresAt },
        signal,
      );
      if (old) {
        const removal = await removeEntry(old, { signal });
        if (removal) await records().remove(removal.journal, { signal });
      }
      return entry;
    },

    importOriginals: (options) => importFindings(options),

    async get(id, options) {
      records();
      const parsed = parseId(id);
      const entry = await readEntry(entryKey(parsed), options);
      if (!entry) throw new StoreError("not_found", "No file has this id", { details: { id } });
      return entry;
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
      const removal = await removeEntry(parsed, options);
      if (!removal) return { removed: false, fileDeleted: false };
      let fileDeleted = false;
      let shared = false;
      for await (const _ of keysUnder(`hashes/${removal.hash}/`, options)) {
        shared = true;
        break;
      }
      if (!shared) {
        options?.signal?.throwIfAborted();
        if (store.removeIf) {
          const result = await store.removeIf(removal.hash, { notWrittenAfter: cutoff }, options);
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

      const start =
        resumeAfter !== undefined ? `hashes/${resumeAfter}/~` : from ? `hashes/${from}` : undefined;
      const blobsAfter = resumeAfter ?? (from ? justBelow(from) : undefined);
      const blobs = blobsOf(blobsAfter, before, { signal });
      const markers = markersOf(start, before, { signal });
      let blob = await blobs.next();
      let marker = await markers.next();
      const lower = (hash: string) => from === undefined || hash >= from;
      while (!blob.done && !lower(blob.value.hash)) blob = await blobs.next();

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

        let live = 0;
        for (const item of group) {
          if (item.exp !== NO_EXPIRY && Number.parseInt(item.exp, 36) < now) {
            if (options.delete) {
              const parsed = parseId(item.id);
              await records().remove(entryKey(parsed), { signal });
              await records().remove(item.key, { signal });
            }
            yield {
              kind: "expired",
              hash,
              entry: refOf(item),
              deleted: options.delete === true,
            };
            continue;
          }
          if (options.checkMarkers && tidTime(item.id) <= cutoff) {
            const parsed = parseId(item.id);
            if ((await records().get(entryKey(parsed), { signal })) === undefined) {
              if (options.delete) await records().remove(item.key, { signal });
              yield {
                kind: "orphan",
                hash,
                entry: refOf(item),
                deleted: options.delete === true,
              };
              continue;
            }
          }
          live++;
        }
        if (held && live === 0 && held.identity.modifiedAt <= cutoff && !(await kept(hash))) {
          let deleted = false;
          if (options.delete && store.removeIf) {
            const result = await store.removeIf(hash, { notWrittenAfter: cutoff }, { signal });
            deleted = result.status === "removed";
          }
          const finding: SweepFinding = {
            kind: "unused",
            hash,
            writtenAt: new Date(held.identity.modifiedAt),
            deleted,
          };
          if (held.size !== undefined) finding.size = held.size;
          yield finding;
        }
      }
    },
  };
}
