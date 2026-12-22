/** How many leading bytes callers pass to detectType. */
export const HEAD_BYTES = 4096;

const ascii = (head: Uint8Array, at: number, text: string): boolean => {
  if (head.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (head[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

const bytesAt = (head: Uint8Array, at: number, values: number[]): boolean =>
  head.length >= at + values.length && values.every((v, i) => head[at + i] === v);

const BOX_BRANDS: Record<string, string> = {
  avif: "image/avif",
  avis: "image/avif",
  heic: "image/heic",
  heix: "image/heic",
  heim: "image/heic",
  heis: "image/heic",
  hevc: "image/heic",
  hevx: "image/heic",
  mif1: "image/heic",
  msf1: "image/heic",
  isom: "video/mp4",
  iso2: "video/mp4",
  mp41: "video/mp4",
  mp42: "video/mp4",
  avc1: "video/mp4",
  dash: "video/mp4",
  "M4V ": "video/mp4",
  "M4A ": "audio/mp4",
  "qt  ": "video/quicktime",
};

function boxType(head: Uint8Array): string | undefined {
  if (!ascii(head, 4, "ftyp") || head.length < 12) return undefined;
  const brand = String.fromCharCode(head[8] ?? 0, head[9] ?? 0, head[10] ?? 0, head[11] ?? 0);
  const found = BOX_BRANDS[brand];
  if (found) return found;
  // Compatible brands follow the major brand and a four-byte minor version.
  const size =
    ((head[0] ?? 0) << 24) | ((head[1] ?? 0) << 16) | ((head[2] ?? 0) << 8) | (head[3] ?? 0);
  const end = Math.min(head.length, size >>> 0);
  for (let at = 16; at + 4 <= end; at += 4) {
    const other =
      BOX_BRANDS[
        String.fromCharCode(head[at] ?? 0, head[at + 1] ?? 0, head[at + 2] ?? 0, head[at + 3] ?? 0)
      ];
    if (other?.startsWith("image/")) return other;
  }
  return undefined;
}

function ebmlType(head: Uint8Array): string {
  const text = String.fromCharCode(...head.subarray(0, Math.min(head.length, 64)));
  const at = text.indexOf("\x42\x82");
  if (at >= 0) {
    const doc = text.slice(at + 3, at + 3 + 8);
    if (doc.startsWith("webm")) return "video/webm";
    if (doc.startsWith("matroska")) return "video/x-matroska";
  }
  return "video/x-matroska";
}

const u16 = (head: Uint8Array, at: number): number => ((head[at] ?? 0) << 8) | (head[at + 1] ?? 0);
const u32le = (head: Uint8Array, at: number): number =>
  ((head[at] ?? 0) |
    ((head[at + 1] ?? 0) << 8) |
    ((head[at + 2] ?? 0) << 16) |
    ((head[at + 3] ?? 0) << 24)) >>>
  0;

/** A font's table directory: its table count and the three search fields that follow it agree. */
function sfntTables(head: Uint8Array): boolean {
  if (head.length < 12) return false;
  const tables = u16(head, 4);
  if (tables < 1 || tables > 255) return false;
  const selector = Math.floor(Math.log2(tables));
  const range = 16 * 2 ** selector;
  return (
    u16(head, 6) === range && u16(head, 8) === selector && u16(head, 10) === tables * 16 - range
  );
}

const SFNT_FLAVOURS = [
  [0, 1, 0, 0],
  [0x4f, 0x54, 0x54, 0x4f],
  [0x74, 0x72, 0x75, 0x65],
];

/** A bitmap's file header: two reserved zero words, then a known header size. */
const BMP_HEADERS = new Set([12, 16, 40, 52, 56, 64, 108, 124]);

/** A MPEG audio frame header of layer II or III with a valid bitrate, sample rate and emphasis. */
function mpegFrame(head: Uint8Array): boolean {
  if (head.length < 4 || head[0] !== 0xff || ((head[1] ?? 0) & 0xe0) !== 0xe0) return false;
  const version = ((head[1] ?? 0) >> 3) & 3;
  const layer = ((head[1] ?? 0) >> 1) & 3;
  const bitrate = (head[2] ?? 0) >> 4;
  const rate = ((head[2] ?? 0) >> 2) & 3;
  return (
    version !== 1 &&
    (layer === 1 || layer === 2) &&
    bitrate !== 0 &&
    bitrate !== 15 &&
    rate !== 3 &&
    ((head[3] ?? 0) & 3) !== 2
  );
}

/** The media type shown by the first bytes of content, or undefined when none is recognised. */
export function detectType(head: Uint8Array): string | undefined {
  if (bytesAt(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (bytesAt(head, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(head, 0, "GIF87a") || ascii(head, 0, "GIF89a")) return "image/gif";
  if (ascii(head, 0, "RIFF")) {
    if (ascii(head, 8, "WEBP")) return "image/webp";
    if (ascii(head, 8, "WAVE")) return "audio/wav";
  }
  if (
    ascii(head, 0, "BM") &&
    bytesAt(head, 6, [0, 0, 0, 0]) &&
    head.length >= 18 &&
    BMP_HEADERS.has(u32le(head, 14))
  )
    return "image/bmp";
  if (bytesAt(head, 0, [0, 0, 1, 0]) && head.length >= 6 && (head[4] ?? 0) > 0)
    return "image/x-icon";
  if (bytesAt(head, 0, [0x49, 0x49, 0x2a, 0]) || bytesAt(head, 0, [0x4d, 0x4d, 0, 0x2a])) {
    return "image/tiff";
  }
  const boxed = boxType(head);
  if (boxed) return boxed;
  if (bytesAt(head, 0, [0x1a, 0x45, 0xdf, 0xa3])) return ebmlType(head);
  if (ascii(head, 0, "OggS") && head[4] === 0) return "audio/ogg";
  // An ID3v2 tag: major version 2 to 4, then a revision below 0xff.
  if (
    ascii(head, 0, "ID3") &&
    (head[3] ?? 0) >= 2 &&
    (head[3] ?? 0) <= 4 &&
    (head[4] ?? 0xff) < 0xff
  )
    return "audio/mpeg";
  if (mpegFrame(head)) return "audio/mpeg";
  // The first metadata block is always STREAMINFO.
  if (ascii(head, 0, "fLaC") && head.length >= 5 && ((head[4] ?? 0) & 0x7f) === 0)
    return "audio/flac";
  if (ascii(head, 0, "%PDF-")) return "application/pdf";
  if (bytesAt(head, 0, [0x50, 0x4b, 3, 4]) || bytesAt(head, 0, [0x50, 0x4b, 5, 6])) {
    return "application/zip";
  }
  if (bytesAt(head, 0, [0x1f, 0x8b, 0x08])) return "application/gzip";
  if (bytesAt(head, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return "application/x-7z-compressed";
  if (ascii(head, 0, "Rar!\x1a\x07")) return "application/vnd.rar";
  if (bytesAt(head, 0, [0, 0x61, 0x73, 0x6d])) return "application/wasm";
  // A web font names the flavour of the font it wraps.
  const wrapped = SFNT_FLAVOURS.some((flavour) => bytesAt(head, 4, flavour));
  if (ascii(head, 0, "wOFF") && wrapped) return "font/woff";
  if (ascii(head, 0, "wOF2") && wrapped) return "font/woff2";
  if ((bytesAt(head, 0, [0, 1, 0, 0]) || ascii(head, 0, "true")) && sfntTables(head))
    return "font/ttf";
  if (ascii(head, 0, "OTTO") && sfntTables(head)) return "font/otf";
  return undefined;
}

/** The types detectType can name. */
export const DETECTABLE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/tiff",
  "image/avif",
  "image/heic",
  "video/mp4",
  "audio/mp4",
  "video/quicktime",
  "video/webm",
  "video/x-matroska",
  "audio/ogg",
  "audio/mpeg",
  "audio/wav",
  "audio/flac",
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/wasm",
  "font/woff",
  "font/woff2",
  "font/ttf",
  "font/otf",
]);

/** A media type in lowercase without parameters or whitespace. */
export function normalType(type: string): string {
  return (type.split(";")[0] ?? "").replace(/\s+/g, "").toLowerCase();
}

const ALIASES: Record<string, string> = {
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "audio/mp3": "audio/mpeg",
  "audio/x-flac": "audio/flac",
  "image/vnd.microsoft.icon": "image/x-icon",
  "application/x-zip-compressed": "application/zip",
  "application/x-gzip": "application/gzip",
  "application/x-rar-compressed": "application/vnd.rar",
};

const canonical = (type: string): string => ALIASES[type] ?? type;

const FAMILIES: ReadonlyArray<ReadonlySet<string>> = [
  new Set(["video/mp4", "audio/mp4", "video/quicktime"]),
  new Set(["video/x-matroska", "video/webm"]),
];

const isZipFamily = (type: string): boolean =>
  type.startsWith("application/vnd.openxmlformats-officedocument.") ||
  type.startsWith("application/vnd.oasis.opendocument.") ||
  type === "application/epub+zip" ||
  type === "application/java-archive";

/** Whether a claimed type fits the detected one: "unknown" when no sign was found and the type cannot be detected. */
export function typeMatches(
  claimed: string,
  detected: string | undefined,
): "match" | "mismatch" | "unknown" {
  const want = canonical(normalType(claimed));
  if (detected === undefined) return DETECTABLE_TYPES.has(want) ? "mismatch" : "unknown";
  const found = canonical(normalType(detected));
  if (want === found) return "match";
  if (found === "application/zip" && isZipFamily(want)) return "match";
  if (FAMILIES.some((family) => family.has(want) && family.has(found))) return "match";
  return "mismatch";
}
