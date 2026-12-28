import { StoreError } from "./blob-store-error.ts";

export const MAX_NAME_LENGTH = 900;
/** The key of a named entry: its encoded name, then its id. */
export const NAME_KEY = /^names\/(.+)\/@\/([0-9a-z]{9}-[0-9a-z]{16})$/;

const encoder = new TextEncoder();
// Each part is literal name data, so a leading U+FEFF belongs to the name.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const invalid = (message: string, reason: string, extra: Record<string, unknown> = {}) =>
  new StoreError("invalid_input", message, { details: { reason, ...extra } });

const DEVICES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  ...Array.from({ length: 10 }, (_, i) => `com${i}`),
  ...Array.from({ length: 10 }, (_, i) => `lpt${i}`),
]);

const escapeByte = (byte: number): string => `~${byte.toString(16).padStart(2, "0")}`;

function bytesOf(part: string): string {
  let out = "";
  for (const byte of encoder.encode(part)) {
    const c = String.fromCharCode(byte);
    out += /[a-z0-9._-]/.test(c) ? c : escapeByte(byte);
  }
  return out.startsWith(".") ? `~2e${out.slice(1)}` : out;
}

const baseOf = (text: string): string => {
  const dot = text.indexOf(".");
  return dot === -1 ? text : text.slice(0, dot);
};

/** One part of a name: bytes outside [a-z0-9._-] as `~xx`, a leading or trailing `.` escaped, a device name's first character escaped. */
function encodePart(part: string): string {
  let out = bytesOf(part);
  if (out.endsWith(".")) out = `${out.slice(0, -1)}~2e`;
  if (DEVICES.has(baseOf(out))) out = escapeByte(out.charCodeAt(0)) + out.slice(1);
  return out;
}

export const encode = (name: string): string => name.split("/").map(encodePart).join("/");

function decodeParts(encoded: string): string {
  const parts = encoded.split("/").map((part) => {
    const bytes: number[] = [];
    for (let i = 0; i < part.length; i++) {
      if (part[i] === "~") {
        const hex = part.slice(i + 1, i + 3);
        if (!/^[0-9a-f]{2}$/.test(hex)) throw new Error("bad escape");
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
      } else bytes.push(part.charCodeAt(i));
    }
    return decoder.decode(new Uint8Array(bytes));
  });
  return parts.join("/");
}

export function decode(encoded: string): string | undefined {
  try {
    const name = decodeParts(encoded);
    return checkedEncoding(name, MAX_NAME_LENGTH) === encoded ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The encoded name, refused when longer than `maxLength`; `null` checks only its form and parts. */
export function checkName(name: unknown, maxLength: number | null = MAX_NAME_LENGTH): string {
  const encoded = checkedEncoding(name, maxLength);
  if (decodeParts(encoded) !== name)
    throw invalid("A name holds a character that cannot be stored", "invalid");
  return encoded;
}

export function nameParts(name: string): string[] {
  if (!name.isWellFormed() || name.includes("\0"))
    throw invalid("A name holds a character that cannot be stored", "invalid");
  const parts = name.split("/");
  for (const part of parts) {
    if (part === "") throw invalid("A name has an empty part", "empty");
    if (part === "." || part === "..") throw invalid("A name may not climb", "climbs");
  }
  return parts;
}

function checkedEncoding(name: unknown, maxLength: number | null): string {
  if (typeof name !== "string" || name === "")
    throw invalid("A name is a non-empty string", "empty");
  const parts = nameParts(name);
  const encoded = parts.map(encodePart);
  const joined = encoded.join("/");
  if (encoded.some((part) => part.length > 240))
    throw invalid(
      "The name is too long: each part between slashes may be up to 240 encoded characters",
      "too_long",
      { maxPartLength: 240 },
    );
  return maxLength === null ? joined : checkLength(joined, maxLength);
}

export function checkLength(joined: string, maxLength: number): string {
  if (joined.length > maxLength)
    throw invalid(
      `The name is too long: its encoded form may be up to ${maxLength} characters in this store`,
      "too_long",
      { maxLength },
    );
  return joined;
}

/**
 * Encoded prefixes, in key order, that together start the encoded form of every name that starts
 * with `literal`: two when its last part could begin a device name, whose first character is
 * escaped (`a` and `~61` for `aux`).
 */
export function listingPrefixes(literal: string): string[] {
  const slash = literal.lastIndexOf("/");
  const done = slash === -1 ? "" : `${encode(literal.slice(0, slash))}/`;
  let end = literal.length;
  while (end > slash + 1 && literal[end - 1] === ".") end--;
  const partial = literal.slice(slash + 1, end);
  if (partial === "") return [done];
  const plain = bytesOf(partial);
  const escaped = escapeByte(plain.charCodeAt(0)) + plain.slice(1);
  if (DEVICES.has(baseOf(partial)) && partial.includes(".")) return [done + escaped];
  const couldBeDevice =
    DEVICES.has(baseOf(partial)) || [...DEVICES].some((device) => device.startsWith(partial));
  return couldBeDevice ? [done + plain, done + escaped] : [done + plain];
}

/** The text before the first wildcard, and a test of a whole name. */
export function globOf(pattern: string): { literal: string; matches: (name: string) => boolean } {
  const first = pattern.search(/[*?]/);
  const literal = first === -1 ? pattern : pattern.slice(0, first);
  const parts = pattern.split("/").map((part) => (part === "**" ? part : Array.from(part)));

  const partMatches = (glob: string[], text: string[]): boolean => {
    let g = 0;
    let t = 0;
    let star = -1;
    let resume = 0;
    while (t < text.length) {
      if (glob[g] === "*") {
        star = g++;
        resume = t;
      } else if (g < glob.length && (glob[g] === "?" || glob[g] === text[t])) {
        g++;
        t++;
      } else if (star !== -1) {
        g = star + 1;
        t = ++resume;
      } else return false;
    }
    while (glob[g] === "*") g++;
    return g === glob.length;
  };

  const matches = (name: string): boolean => {
    const names = name.split("/").map((part) => Array.from(part));
    const memo = new Map<number, boolean>();
    const at = (i: number, j: number): boolean => {
      if (i === parts.length) return j === names.length;
      const key = i * (names.length + 1) + j;
      const known = memo.get(key);
      if (known !== undefined) return known;
      const part = parts[i] as string | string[];
      const result =
        part === "**"
          ? at(i + 1, j) || (j < names.length && at(i, j + 1))
          : j < names.length &&
            partMatches(part as string[], names[j] as string[]) &&
            at(i + 1, j + 1);
      memo.set(key, result);
      return result;
    };
    return at(0, 0);
  };
  return { literal, matches };
}
