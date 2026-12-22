import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzipSync, inflateRawSync } from "node:zlib";

const run = promisify(execFile);
const repoRoot = resolve(import.meta.dirname, "../..");

/** Packs the package as `pnpm pack` publishes it into `dir/packs` and returns the gzipped
 * tarball. */
export async function packTarball(dir: string): Promise<Buffer> {
  const packs = join(dir, "packs");
  await mkdir(packs);
  // pnpm sets npm_execpath to itself (a script or a binary) when it runs the tests; otherwise use
  // pnpm from PATH.
  const self = process.env.npm_execpath;
  const pnpm = self && basename(self).startsWith("pnpm") ? self : "pnpm";
  const [cmd, pre] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
  await run(cmd, [...pre, "pack", "--pack-destination", packs], {
    cwd: repoRoot,
    timeout: 120_000,
  });
  const tarball = (await readdir(packs)).find((name) => name.endsWith(".tgz"));
  assert.ok(tarball, "pnpm pack wrote no tarball");
  return readFile(join(packs, tarball));
}

/** A gzipped tarball's regular files, in order, by their full path. Reads ustar names (prefix
 * plus name), a pax `path` record and a GNU long name (`L`), so a long path is never cut to its
 * header field. Directories and pax global headers carry no file and are passed over; any other
 * entry type (a hard link, a symlink, a device) is refused, never skipped. */
export function tarFiles(tgz: Buffer): { name: string; body: Buffer }[] {
  const tar = gunzipSync(tgz);
  const files: { name: string; body: Buffer }[] = [];
  let longName: string | undefined;
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (from: number, to: number) =>
      header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const prefix = field(345, 500);
    const size = Number.parseInt(field(124, 136).trim() || "0", 8);
    const type = field(156, 157);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longName = paxPath(body) ?? longName;
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "g") continue; // pax global header: no per-entry path
    const name = longName ?? (prefix ? `${prefix}/` : "") + field(0, 100);
    longName = undefined;
    if (type === "5") continue; // directory: no file of its own
    if (type !== "0" && type !== "") throw new Error(`tar: entry ${name} has type ${type}`);
    files.push({ name, body: Buffer.from(body) });
  }
  return files;
}

/** The `path` record of a pax extended header (`<length> path=<value>\n` records, the length
 * counted in bytes), if any. */
function paxPath(records: Buffer): string | undefined {
  let path: string | undefined;
  for (let at = 0; at < records.length; ) {
    const space = records.indexOf(0x20, at);
    const length = Number.parseInt(records.subarray(at, space).toString("ascii"), 10);
    if (!(space > at && length > 0)) break;
    const record = records.subarray(space + 1, at + length - 1).toString("utf8");
    if (record.startsWith("path=")) path = record.slice(5);
    at += length;
  }
  return path;
}

/** One tar entry: a 512-byte header (name, size, type) and its body padded to 512 bytes. */
export function tarEntry(name: string, type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write(type, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

/** A named member of a zip: central directory, then the raw deflate body. */
export function zipMember(zip: Buffer, wanted: string): Buffer {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("zip has no end record");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("zip: bad directory");
    const method = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    at += 46 + nameLength + extraLength + commentLength;
    if (name.split("/").pop() !== wanted) continue;
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const body = zip.subarray(start, start + size);
    if (method === 0) return Buffer.from(body);
    if (method === 8) return inflateRawSync(body);
    throw new Error(`zip: method ${method} is not supported`);
  }
  throw new Error(`zip: ${wanted} is not in the zip`);
}
