import { StoreError } from "./blob-store-core.ts";

const invalid = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new StoreError("invalid_input", message, { details: { reason, ...extra } });

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
const SIG_DESCRIPTOR = 0x08074b50;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
// zlib's deflateBound: the most deflate can grow `size` bytes (stored blocks and headers).
const deflateBound = (size: number): number =>
  size + Math.ceil(size / 4096) + Math.ceil(size / 16384) + Math.ceil(size / 33554432) + 13;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;

const TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Continues a CRC-32 over `bytes`; start from 0 and feed each result back in. */
export function crc32(bytes: Uint8Array, previous = 0): number {
  let c = ~previous >>> 0;
  for (let i = 0; i < bytes.length; i++)
    c = (TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Turns an async generator into a pull-based stream; `hooks.cancel` stops whatever the generator is waiting on. */
function streamOf(
  run: (hooks: {
    cancel?: (reason?: unknown) => void;
  }) => AsyncGenerator<Uint8Array, void, undefined>,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const hooks: { cancel?: (reason?: unknown) => void } = {};
  let generator: AsyncGenerator<Uint8Array, void, undefined> | undefined;
  let finished = false;
  let onAbort: (() => void) | undefined;
  const stop = (reason?: unknown) => {
    finished = true;
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    hooks.cancel?.(reason);
    generator?.return().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      generator = run(hooks);
      if (!signal) return;
      onAbort = () => {
        if (finished) return;
        const reason = signal.reason;
        stop(reason);
        controller.error(reason);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      if (finished || !generator) return;
      try {
        const next = await generator.next();
        if (finished) return;
        if (next.done) {
          finished = true;
          if (onAbort) signal?.removeEventListener("abort", onAbort);
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        if (finished) return;
        stop(error);
        controller.error(error);
      }
    },
    cancel(reason) {
      stop(reason);
    },
  });
}

export interface ZipSourceEntry {
  /** The name inside the archive, written as given. */
  path: string;
  /** The exact number of bytes `open` yields. */
  size: number;
  modifiedAt?: Date;
  open(signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
}

const dosStamp = (date: Date): { time: number; day: number } => {
  const stamp = Number.isNaN(date.getTime()) ? new Date() : date;
  const year = Math.min(2107, Math.max(1980, stamp.getUTCFullYear()));
  const clamped = year !== stamp.getUTCFullYear();
  const at = clamped
    ? year === 1980
      ? { m: 1, d: 1, h: 0, mi: 0, s: 0 }
      : { m: 12, d: 31, h: 23, mi: 59, s: 58 }
    : {
        m: stamp.getUTCMonth() + 1,
        d: stamp.getUTCDate(),
        h: stamp.getUTCHours(),
        mi: stamp.getUTCMinutes(),
        s: stamp.getUTCSeconds() & ~1,
      };
  return {
    time: (at.h << 11) | (at.mi << 5) | (at.s >> 1),
    day: ((year - 1980) << 9) | (at.m << 5) | at.d,
  };
};

type Source = Iterable<ZipSourceEntry> | AsyncIterable<ZipSourceEntry>;

function iteratorOf(entries: Source): AsyncIterator<ZipSourceEntry> | Iterator<ZipSourceEntry> {
  if ((typeof entries !== "object" && typeof entries !== "function") || entries === null)
    throw new StoreError("invalid_input", "entries must be an iterable or async iterable object");
  const source = entries as Partial<AsyncIterable<ZipSourceEntry> & Iterable<ZipSourceEntry>>;
  const asyncIterator = source[Symbol.asyncIterator];
  if (typeof asyncIterator === "function") return asyncIterator.call(source);
  const iterator = source[Symbol.iterator];
  if (typeof iterator === "function") return iterator.call(source);
  throw new StoreError("invalid_input", "entries must be an iterable or async iterable object");
}

interface CentralRecord {
  bytes: Uint8Array;
}

function localHeader(
  name: Uint8Array,
  stamp: { time: number; day: number },
  method: 0 | 8,
  zip64: boolean,
  empty: boolean,
) {
  const extra = zip64 ? 20 : 0;
  const out = new Uint8Array(30 + name.length + extra);
  const v = viewOf(out);
  v.setUint32(0, SIG_LOCAL, true);
  v.setUint16(4, zip64 ? 45 : 20, true);
  v.setUint16(6, FLAG_UTF8 | (empty ? 0 : FLAG_DESCRIPTOR), true);
  v.setUint16(8, method, true);
  v.setUint16(10, stamp.time, true);
  v.setUint16(12, stamp.day, true);
  if (zip64) {
    v.setUint32(18, MAX32, true);
    v.setUint32(22, MAX32, true);
  }
  v.setUint16(26, name.length, true);
  v.setUint16(28, extra, true);
  out.set(name, 30);
  if (zip64) {
    v.setUint16(30 + name.length, 1, true);
    v.setUint16(32 + name.length, 16, true);
  }
  return out;
}

function centralRecord(args: {
  name: Uint8Array;
  stamp: { time: number; day: number };
  method: 0 | 8;
  flags: number;
  crc: number;
  compressed: number;
  size: number;
  offset: number;
  zip64: boolean;
}): CentralRecord {
  const bigOffset = args.offset >= MAX32;
  const extraLength = args.zip64 || bigOffset ? 4 + (args.zip64 ? 16 : 0) + (bigOffset ? 8 : 0) : 0;
  const out = new Uint8Array(46 + args.name.length + extraLength);
  const v = viewOf(out);
  v.setUint32(0, SIG_CENTRAL, true);
  v.setUint16(4, 45, true);
  v.setUint16(6, args.zip64 || bigOffset ? 45 : 20, true);
  v.setUint16(8, args.flags, true);
  v.setUint16(10, args.method, true);
  v.setUint16(12, args.stamp.time, true);
  v.setUint16(14, args.stamp.day, true);
  v.setUint32(16, args.crc, true);
  v.setUint32(20, args.zip64 ? MAX32 : args.compressed, true);
  v.setUint32(24, args.zip64 ? MAX32 : args.size, true);
  v.setUint16(28, args.name.length, true);
  v.setUint16(30, extraLength, true);
  v.setUint32(42, bigOffset ? MAX32 : args.offset, true);
  out.set(args.name, 46);
  if (extraLength) {
    let at = 46 + args.name.length;
    v.setUint16(at, 1, true);
    v.setUint16(at + 2, extraLength - 4, true);
    at += 4;
    if (args.zip64) {
      v.setBigUint64(at, BigInt(args.size), true);
      v.setBigUint64(at + 8, BigInt(args.compressed), true);
      at += 16;
    }
    if (bigOffset) v.setBigUint64(at, BigInt(args.offset), true);
  }
  return { bytes: out };
}

/** Streams `entries` out as one ZIP. Entries are pulled and opened one at a time; memory holds only each entry's directory record. */
export function writeZip(
  entries: Source,
  options: { signal?: AbortSignal } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return streamOf(async function* (hooks) {
    const iterator = iteratorOf(entries);
    const records: CentralRecord[] = [];
    let offset = 0;
    let count = 0;
    try {
      for (;;) {
        options.signal?.throwIfAborted();
        const next = await iterator.next();
        if (next.done) break;
        const entry = next.value;
        if (!Number.isSafeInteger(entry.size) || entry.size < 0)
          throw invalid("entry size must be a non-negative integer", "invalid", {
            path: entry.path,
          });
        const name = encoder.encode(entry.path);
        if (name.length > MAX16)
          throw invalid("entry path is too long", "invalid", { path: entry.path });
        const stamp = dosStamp(entry.modifiedAt ?? new Date());
        const empty = entry.size === 0;
        const method = empty ? 0 : 8;
        const zip64 = deflateBound(entry.size) >= MAX32 || (!empty && offset >= MAX32);
        const header = localHeader(name, stamp, method, zip64, empty);
        const start = offset;
        offset += header.length;
        yield header;
        let crc = 0;
        let compressed = 0;
        if (!empty) {
          const source = await entry.open(options.signal);
          let size = 0;
          const counter = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              size += chunk.length;
              if (size > entry.size)
                throw invalid("entry is longer than its declared size", "size_mismatch", {
                  path: entry.path,
                });
              crc = crc32(chunk, crc);
              controller.enqueue(chunk);
            },
            flush() {
              if (size !== entry.size)
                throw invalid("entry is shorter than its declared size", "size_mismatch", {
                  path: entry.path,
                });
            },
          });
          const reader = source
            .pipeThrough(counter)
            .pipeThrough(
              new CompressionStream("deflate-raw") as unknown as TransformStream<
                Uint8Array,
                Uint8Array
              >,
            )
            .getReader();
          hooks.cancel = (reason) => void reader.cancel(reason).catch(() => {});
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              compressed += part.value.length;
              offset += part.value.length;
              yield part.value;
            }
          } finally {
            hooks.cancel = undefined;
            await reader.cancel().catch(() => {});
          }
          if (!zip64 && compressed > MAX32)
            throw invalid("entry is too large for a ZIP", "too_large", { path: entry.path });
          const descriptor = new Uint8Array(zip64 ? 24 : 16);
          const d = viewOf(descriptor);
          d.setUint32(0, SIG_DESCRIPTOR, true);
          d.setUint32(4, crc, true);
          if (zip64) {
            d.setBigUint64(8, BigInt(compressed), true);
            d.setBigUint64(16, BigInt(entry.size), true);
          } else {
            d.setUint32(8, compressed, true);
            d.setUint32(12, entry.size, true);
          }
          offset += descriptor.length;
          yield descriptor;
        }
        records.push(
          centralRecord({
            name,
            stamp,
            method,
            flags: FLAG_UTF8 | (empty ? 0 : FLAG_DESCRIPTOR),
            crc,
            compressed,
            size: entry.size,
            offset: start,
            zip64,
          }),
        );
        count++;
      }
      const directoryOffset = offset;
      let directorySize = 0;
      for (const record of records) {
        directorySize += record.bytes.length;
        yield record.bytes;
      }
      const big = count >= MAX16 || directoryOffset >= MAX32 || directorySize >= MAX32;
      const tail = new Uint8Array(big ? 56 + 20 + 22 : 22);
      const t = viewOf(tail);
      let at = 0;
      if (big) {
        t.setUint32(0, SIG_EOCD64, true);
        t.setBigUint64(4, 44n, true);
        t.setUint16(12, 45, true);
        t.setUint16(14, 45, true);
        t.setBigUint64(24, BigInt(count), true);
        t.setBigUint64(32, BigInt(count), true);
        t.setBigUint64(40, BigInt(directorySize), true);
        t.setBigUint64(48, BigInt(directoryOffset), true);
        t.setUint32(56, SIG_LOCATOR64, true);
        t.setBigUint64(64, BigInt(directoryOffset + directorySize), true);
        t.setUint32(72, 1, true);
        at = 76;
      }
      t.setUint32(at, SIG_EOCD, true);
      t.setUint16(at + 8, Math.min(count, MAX16), true);
      t.setUint16(at + 10, Math.min(count, MAX16), true);
      t.setUint32(at + 12, Math.min(directorySize, MAX32), true);
      t.setUint32(at + 16, Math.min(directoryOffset, MAX32), true);
      yield tail;
    } finally {
      await (iterator as { return?: () => unknown }).return?.();
    }
  }, options.signal);
}

export interface ZipLimits {
  maxEntries: number;
  maxBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 10_000, maxBytes: 1_073_741_824 };

export interface ZipDirectoryEntry {
  path: string;
  size: number;
  compressedSize: number;
  method: 0 | 8;
  crc32: number;
  modifiedAt: Date;
  /** Where the entry's local header starts in the archive. */
  headerOffset: number;
}

const corrupt = (message: string) => invalid(message, "corrupt");

export function checkZipPath(path: unknown, kind: "file" | "directory"): asserts path is string {
  if (typeof path !== "string" || !path.isWellFormed())
    throw invalid("A ZIP path must be a well-formed string", "invalid");
  // A colon can be literal name data. Reject drive roots and drive-relative parent traversal.
  const driveEscape = /^[A-Za-z]:(?:\/|\.\.(?:\/|$))/.test(path);
  const name = kind === "directory" ? path.slice(0, -1) : path;
  if (
    driveEscape ||
    path.includes("\\") ||
    path.includes("\0") ||
    name.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    throw invalid("ZIP entry leaves its target", "climbs", { path });
}

const safeNumber = (value: bigint): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw corrupt("ZIP value is out of range");
  return Number(value);
};

class ByteReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = new Uint8Array(0);
  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }
  async take(length: number): Promise<Uint8Array> {
    while (this.buffer.length < length) {
      const part = await this.reader.read();
      if (part.done) throw corrupt("ZIP directory ends early");
      const joined = new Uint8Array(this.buffer.length + part.value.length);
      joined.set(this.buffer);
      joined.set(part.value, this.buffer.length);
      this.buffer = joined;
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }
  close() {
    return this.reader.cancel().catch(() => {});
  }
}

const slice = async (source: Blob, start: number, end: number): Promise<Uint8Array> => {
  if (start < 0 || end > source.size || start > end)
    throw corrupt("ZIP structure points outside the archive");
  return new Uint8Array(await source.slice(start, end).arrayBuffer());
};

/** Reads and checks the whole directory of a ZIP; directory entries are left out. */
export async function readZipDirectory(
  source: Blob,
  limits: ZipLimits,
  signal?: AbortSignal,
): Promise<ZipDirectoryEntry[]> {
  const size = source.size;
  const tailStart = Math.max(0, size - 65557);
  const tail = await slice(source, tailStart, size);
  const tv = viewOf(tail);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === SIG_EOCD && i + 22 + tv.getUint16(i + 20, true) <= tail.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw corrupt("not a ZIP archive");
  let count = tv.getUint16(eocd + 10, true);
  let directorySize = tv.getUint32(eocd + 12, true);
  let directoryOffset = tv.getUint32(eocd + 16, true);
  const locatorAt = eocd - 20;
  const hasLocator = locatorAt >= 0 && tv.getUint32(locatorAt, true) === SIG_LOCATOR64;
  // A count of exactly 65535 with no locator is a plain archive of that many entries.
  const sizesMarked = directorySize === MAX32 || directoryOffset === MAX32;
  if (sizesMarked && !hasLocator) throw corrupt("ZIP64 locator is missing");
  if (hasLocator && (count === MAX16 || sizesMarked)) {
    const recordAt = safeNumber(tv.getBigUint64(locatorAt + 8, true));
    const record = await slice(source, recordAt, recordAt + 56);
    const rv = viewOf(record);
    if (rv.getUint32(0, true) !== SIG_EOCD64) throw corrupt("ZIP64 record is missing");
    count = safeNumber(rv.getBigUint64(32, true));
    directorySize = safeNumber(rv.getBigUint64(40, true));
    directoryOffset = safeNumber(rv.getBigUint64(48, true));
  }
  if (count > limits.maxEntries)
    throw invalid("ZIP has too many entries", "too_many_entries", { limit: limits.maxEntries });
  if (directoryOffset + directorySize > size) throw corrupt("ZIP directory is outside the archive");

  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const reader = new ByteReader(
    source.slice(directoryOffset, directoryOffset + directorySize).stream(),
  );
  const entries: ZipDirectoryEntry[] = [];
  let total = 0;
  try {
    for (let n = 0; n < count; n++) {
      signal?.throwIfAborted();
      const fixed = await reader.take(46);
      const v = viewOf(fixed);
      if (v.getUint32(0, true) !== SIG_CENTRAL) throw corrupt("ZIP directory record is damaged");
      const flags = v.getUint16(8, true);
      const method = v.getUint16(10, true);
      const nameLength = v.getUint16(28, true);
      const extraLength = v.getUint16(30, true);
      const commentLength = v.getUint16(32, true);
      const nameBytes = (await reader.take(nameLength)).slice();
      const extra = (await reader.take(extraLength)).slice();
      await reader.take(commentLength);
      let path: string;
      try {
        path = decoder.decode(nameBytes);
      } catch {
        throw invalid("ZIP entry name is not UTF-8", "invalid");
      }
      const directory = path.endsWith("/");
      checkZipPath(path, directory ? "directory" : "file");
      if (flags & 1 || (method !== 0 && method !== 8))
        throw new StoreError(
          "unsupported",
          "ZIP entry is encrypted or uses an unsupported method",
          {
            details: { path },
          },
        );
      let usize = v.getUint32(24, true);
      let csize = v.getUint32(20, true);
      let headerOffset = v.getUint32(42, true);
      let uBig: number | undefined;
      let cBig: number | undefined;
      let oBig: number | undefined;
      const ev = viewOf(extra);
      for (let at = 0; at + 4 <= extra.length; ) {
        const id = ev.getUint16(at, true);
        const length = ev.getUint16(at + 2, true);
        if (at + 4 + length > extra.length) throw corrupt("ZIP extra field is damaged");
        if (id === 1) {
          let p = at + 4;
          const end = p + length;
          const read = () => {
            if (p + 8 > end) throw corrupt("ZIP64 field is damaged");
            const value = safeNumber(ev.getBigUint64(p, true));
            p += 8;
            return value;
          };
          if (usize === MAX32) uBig = read();
          if (csize === MAX32) cBig = read();
          if (headerOffset === MAX32) oBig = read();
        }
        at += 4 + length;
      }
      usize = uBig ?? usize;
      csize = cBig ?? csize;
      headerOffset = oBig ?? headerOffset;
      if (method === 0 && usize !== csize) throw corrupt("stored ZIP entry has two sizes");
      const day = v.getUint16(14, true);
      const time = v.getUint16(12, true);
      const modifiedAt = new Date(
        Date.UTC(
          1980 + (day >> 9),
          ((day >> 5) & 15) - 1,
          day & 31,
          time >> 11,
          (time >> 5) & 63,
          (time & 31) * 2,
        ),
      );
      if (directory) continue;
      total += usize;
      entries.push({
        path,
        size: usize,
        compressedSize: csize,
        method: method as 0 | 8,
        crc32: v.getUint32(16, true),
        modifiedAt,
        headerOffset,
      });
    }
  } finally {
    await reader.close();
  }
  if (total > limits.maxBytes)
    throw invalid("ZIP unpacks to too much", "too_large", { limit: limits.maxBytes });
  return entries;
}

/** Streams one entry's bytes, counting every output byte against `budget` and checking size and CRC-32 before the last chunk is released. */
export function openZipEntry(
  source: Blob,
  entry: ZipDirectoryEntry,
  budget: { remaining: number },
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  return streamOf(async function* (hooks) {
    const local = await slice(source, entry.headerOffset, entry.headerOffset + 30);
    const lv = viewOf(local);
    if (lv.getUint32(0, true) !== SIG_LOCAL) throw corrupt("ZIP local header is damaged");
    const start = entry.headerOffset + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
    const end = start + entry.compressedSize;
    if (end > source.size) throw corrupt("ZIP entry data is outside the archive");
    let stream: ReadableStream<Uint8Array> = source.slice(start, end).stream();
    if (entry.method === 8)
      stream = stream.pipeThrough(
        new DecompressionStream("deflate-raw") as unknown as TransformStream<
          Uint8Array,
          Uint8Array
        >,
      );
    const reader = stream.getReader();
    hooks.cancel = (reason) => void reader.cancel(reason).catch(() => {});
    let held: Uint8Array | undefined;
    let produced = 0;
    let crc = 0;
    try {
      for (;;) {
        signal?.throwIfAborted();
        let part: Awaited<ReturnType<typeof reader.read>>;
        try {
          part = await reader.read();
        } catch (error) {
          if (error instanceof StoreError) throw error;
          throw new StoreError("invalid_input", "ZIP entry data is damaged", {
            cause: error,
            details: { reason: "corrupt", path: entry.path },
          });
        }
        if (part.done) break;
        const chunk = part.value;
        budget.remaining -= chunk.length;
        if (budget.remaining < 0)
          throw invalid("ZIP unpacks to too much", "too_large", { path: entry.path });
        produced += chunk.length;
        if (produced > entry.size)
          throw invalid("ZIP entry is longer than it declares", "corrupt", { path: entry.path });
        crc = crc32(chunk, crc);
        if (held) yield held;
        held = chunk;
      }
    } finally {
      hooks.cancel = undefined;
      await reader.cancel().catch(() => {});
    }
    if (produced !== entry.size)
      throw invalid("ZIP entry is shorter than it declares", "corrupt", { path: entry.path });
    if (crc !== entry.crc32)
      throw invalid("ZIP entry fails its CRC-32", "crc", { path: entry.path });
    if (held) yield held;
  }, signal);
}
