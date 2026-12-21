import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { cleanup, tempDir } from "./fixture.ts";
import { tarFiles } from "./pack.ts";

export const VERSION = "1.12.0";
const BASE = `https://github.com/versity/versitygw/releases/download/v${VERSION}`;

/** Published sha256 of each release asset, from the release's checksums.txt. */
const DIGESTS: Record<string, string> = {
  [`versitygw_v${VERSION}_Darwin_arm64.tar.gz`]:
    "82ac17ed41ab90feff4faf02c4e97ed9ef6bbfa5f20575171376deb54b40f6b3",
  [`versitygw_v${VERSION}_Darwin_x86_64.tar.gz`]:
    "89f9e40c397aeeff7d83d9452782a42078210df14d29cd00b1d85144eff5aa9a",
  [`versitygw_v${VERSION}_Linux_arm64.tar.gz`]:
    "3d7f2cf798db0d50029af945a713cf0377b67a50d314b0ad3f4b0fe47970d7b6",
  [`versitygw_v${VERSION}_Linux_x86_64.tar.gz`]:
    "15b44981a0e50e3c96eaa44c416b396a12122fe3f625e71f2db1c26cf36d508e",
  [`versitygw_v${VERSION}_Windows_arm64.zip`]:
    "70c6c30319257779d4f57035d1602a704c21d053b8c34def10a62242d6b8121f",
  [`versitygw_v${VERSION}_Windows_x86_64.zip`]:
    "7781769570a5e85cdeb3bcb02f9206f51267a335a16bf536123e07397f45a31d",
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function assetName(): string {
  const os = ({ linux: "Linux", darwin: "Darwin", win32: "Windows" } as Record<string, string>)[
    process.platform
  ];
  const arch = ({ x64: "x86_64", arm64: "arm64" } as Record<string, string>)[process.arch];
  if (!os || !arch)
    throw new Error(`versitygw: no release for ${process.platform}/${process.arch}`);
  return `versitygw_v${VERSION}_${os}_${arch}.${os === "Windows" ? "zip" : "tar.gz"}`;
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`versitygw: GET ${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** The `versitygw.exe` member of a zip: central directory, then the raw deflate body. */
function zipMember(zip: Buffer, wanted: string): Buffer {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("versitygw: zip has no end record");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("versitygw: bad zip directory");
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
    throw new Error(`versitygw: zip method ${method} is not supported`);
  }
  throw new Error(`versitygw: ${wanted} is not in the zip`);
}

let binary: Promise<string> | undefined;

/** The verified release binary, cached with its archive under node_modules/.cache. */
export function versitygwBinary(): Promise<string> {
  binary ??= fetchBinary();
  return binary;
}

async function fetchBinary(): Promise<string> {
  const asset = assetName();
  const pinned = DIGESTS[asset];
  if (!pinned) throw new Error(`versitygw: no pinned digest for ${asset}`);
  const dir = fileURLToPath(
    new URL(`../../node_modules/.cache/versitygw/${VERSION}/`, import.meta.url),
  );
  await mkdir(dir, { recursive: true });
  const archivePath = join(dir, asset);

  let archive: Buffer | undefined;
  try {
    const cached = await readFile(archivePath);
    if (sha256(cached) === pinned) archive = cached;
  } catch {
    // not cached yet
  }
  if (!archive) {
    const [sums, fetched] = await Promise.all([
      download(`${BASE}/checksums.txt`),
      download(`${BASE}/${asset}`),
    ]);
    const digest = sha256(fetched);
    const line = sums
      .toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .find((parts) => parts[1]?.replace(/^\*/, "") === asset);
    if (line?.[0] !== digest) {
      throw new Error(
        `versitygw: ${asset} sha256 ${digest} differs from checksums.txt (${line?.[0]})`,
      );
    }
    if (digest !== pinned) {
      throw new Error(`versitygw: ${asset} sha256 ${digest} differs from the pinned ${pinned}`);
    }
    const partial = `${archivePath}.${process.pid}.part`;
    await writeFile(partial, fetched);
    await rename(partial, archivePath);
    archive = fetched;
  }

  const exe = process.platform === "win32";
  const wanted = exe ? "versitygw.exe" : "versitygw";
  const body = exe
    ? zipMember(archive, wanted)
    : tarFiles(archive).find((f) => f.name.split("/").pop() === wanted)?.body;
  if (!body) throw new Error(`versitygw: ${wanted} is not in ${asset}`);
  const target = join(dir, `${process.pid}-${wanted}`);
  await writeFile(target, body);
  await chmod(target, 0o755);
  return target;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export interface VersityGateway {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  root: string;
  bucket(name: string): Promise<void>;
  stop(): Promise<void>;
}

export async function startVersityGateway(): Promise<VersityGateway> {
  const exe = await versitygwBinary();
  const root = await tempDir("versitygw");
  // Object metadata lives in a sidecar folder outside the root: Windows has no extended attributes,
  // and the same mode on every OS keeps one path under test.
  const sidecar = await tempDir("versitygw-meta");
  const versions = await tempDir("versitygw-versions");
  const accessKey = randomBytes(8).toString("hex");
  const secretKey = randomBytes(16).toString("hex");
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}`;
  let output = "";
  let exited: string | undefined;
  const child: ChildProcess = spawn(
    exe,
    [
      "--port",
      `127.0.0.1:${port}`,
      "posix",
      "--sidecar",
      sidecar,
      "--versioning-dir",
      versions,
      root,
    ],
    {
      env: { ...process.env, ROOT_ACCESS_KEY: accessKey, ROOT_SECRET_KEY: secretKey },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk}`.slice(-20000);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  child.once("exit", (code, signal) => {
    exited = `exited with ${code ?? signal}`;
  });
  child.once("error", (error) => {
    exited = `failed to start: ${error.message}`;
  });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await done;
    }
    // The binary is extracted per process (see versitygwBinary); only the verified archive is kept.
    await cleanup(root, sidecar, versions, exe);
  };

  const deadline = Date.now() + 15000;
  for (;;) {
    if (exited) {
      await cleanup(root, sidecar, versions, exe);
      throw new Error(`versitygw ${exited}\n${output}`);
    }
    try {
      await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
      break;
    } catch {
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`versitygw did not answer within 15 s\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return {
    endpoint,
    accessKey,
    secretKey,
    root,
    bucket: async (name) => {
      await mkdir(join(root, name), { recursive: true });
    },
    stop,
  };
}
