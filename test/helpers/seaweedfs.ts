// SeaweedFS (Apache-2.0) as a second self-hosted S3 service. `weed server` needs a Unix-domain
// socket, so the master, a volume server and a filer with its S3 gateway run as three processes.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, tempDir } from "./fixture.ts";
import { tarFiles, zipMember } from "./pack.ts";

export const VERSION = "4.59";
const BASE = `https://github.com/seaweedfs/seaweedfs/releases/download/${VERSION}`;

/** sha256 of each release asset; the release publishes only md5 sidecars. */
const DIGESTS: Record<string, string> = {
  "linux_amd64.tar.gz": "6d4d63ecde9772b34aea4a23d159179dab050ad5d0163d2718d619c88728d8ab",
  "linux_arm64.tar.gz": "671fec214cf7ffcd92be414524790d726f77676e874d12f7d0f58d504456bf08",
  "darwin_amd64.tar.gz": "3cfc0e8a0bf0e7e3062cc178827a6ce99d1395780457c3679cd18d447030597a",
  "darwin_arm64.tar.gz": "a4264d3e8aacc785be75a8e1b6407724c0d9d64dd398f0ba9d02846be3cdde67",
  "windows_amd64.zip": "319d9bcf31f5b3bf011519c141a7670cb03db219240353c5a5703f72f8a94481",
};

const hash = (algorithm: string, bytes: Uint8Array) =>
  createHash(algorithm).update(bytes).digest("hex");

function assetFor(platform: string, arch: string): string | undefined {
  const os = ({ linux: "linux", darwin: "darwin", win32: "windows" } as Record<string, string>)[
    platform
  ];
  const cpu = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[arch];
  const asset = `${os}_${cpu}.${os === "windows" ? "zip" : "tar.gz"}`;
  return os && cpu && asset in DIGESTS ? asset : undefined;
}

/** Why this platform cannot run SeaweedFS, or undefined when a release exists for it. */
export function seaweedfsUnavailable(): string | undefined {
  return assetFor(process.platform, process.arch)
    ? undefined
    : `SeaweedFS ${VERSION} has no release for ${process.platform}/${process.arch}`;
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`seaweedfs: GET ${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

let binary: Promise<string> | undefined;

/** The verified release binary, cached with its archive under node_modules/.cache. */
export function seaweedfsBinary(): Promise<string> {
  binary ??= fetchBinary();
  return binary;
}

async function fetchBinary(): Promise<string> {
  const asset = assetFor(process.platform, process.arch);
  const pinned = asset && DIGESTS[asset];
  if (!asset || !pinned) throw new Error(seaweedfsUnavailable());
  const dir = fileURLToPath(
    new URL(`../../node_modules/.cache/seaweedfs/${VERSION}/`, import.meta.url),
  );
  await mkdir(dir, { recursive: true });
  const archivePath = join(dir, asset);

  let archive: Buffer | undefined;
  try {
    const cached = await readFile(archivePath);
    if (hash("sha256", cached) === pinned) archive = cached;
  } catch {
    // not cached yet
  }
  if (!archive) {
    const [sidecar, fetched] = await Promise.all([
      download(`${BASE}/${asset}.md5`),
      download(`${BASE}/${asset}`),
    ]);
    const md5 = hash("md5", fetched);
    const published = sidecar.toString("utf8").trim().split(/\s+/)[0];
    if (published !== md5) {
      throw new Error(`seaweedfs: ${asset} md5 ${md5} differs from its sidecar (${published})`);
    }
    const digest = hash("sha256", fetched);
    if (digest !== pinned) {
      throw new Error(`seaweedfs: ${asset} sha256 ${digest} differs from the pinned ${pinned}`);
    }
    const partial = `${archivePath}.${process.pid}.part`;
    await writeFile(partial, fetched);
    await rename(partial, archivePath);
    archive = fetched;
  }

  const exe = process.platform === "win32";
  const wanted = exe ? "weed.exe" : "weed";
  const body = exe
    ? zipMember(archive, wanted)
    : tarFiles(archive).find((f) => f.name.split("/").pop() === wanted)?.body;
  if (!body) throw new Error(`seaweedfs: ${wanted} is not in ${asset}`);
  const target = join(dir, `${process.pid}-${wanted}`);
  await writeFile(target, body);
  await chmod(target, 0o755);
  return target;
}

function freePorts(count: number): Promise<number[]> {
  const open = () =>
    new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve({
          port: typeof address === "object" && address ? address.port : 0,
          close: () => new Promise((done) => server.close(() => done())),
        });
      });
    });
  // Hold every listener until all ports are chosen so no two are the same.
  return Promise.all(Array.from({ length: count }, open)).then(async (held) => {
    await Promise.all(held.map((h) => h.close()));
    return held.map((h) => h.port);
  });
}

export interface SeaweedFs {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  stop(): Promise<void>;
}

export async function startSeaweedFs(): Promise<SeaweedFs> {
  const exe = await seaweedfsBinary();
  const root = await tempDir("seaweedfs");
  const accessKey = randomBytes(8).toString("hex");
  const secretKey = randomBytes(16).toString("hex");
  const [mPort, mGrpc, vPort, vGrpc, fPort, fGrpc, sPort, sGrpc] = await freePorts(8);
  const endpoint = `http://127.0.0.1:${sPort}`;
  const configPath = join(root, "s3.json");
  await Promise.all(["master", "volume", "filer"].map((d) => mkdir(join(root, d))));
  await writeFile(
    configPath,
    JSON.stringify({
      identities: [
        {
          name: "suite",
          credentials: [{ accessKey, secretKey }],
          actions: ["Admin", "Read", "Write", "List", "Tagging"],
        },
      ],
    }),
  );

  let output = "";
  let exited: string | undefined;
  const children: ChildProcess[] = [];
  const launch = (name: string, args: string[]) => {
    const child = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"] });
    const collect = (chunk: Buffer) => {
      output = `${output}[${name}] ${chunk}`.slice(-20000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("exit", (code, signal) => {
      exited ??= `${name} exited with ${code ?? signal}`;
    });
    child.once("error", (error) => {
      exited ??= `${name} failed to start: ${error.message}`;
    });
    children.push(child);
  };
  const host = ["-ip=127.0.0.1", "-ip.bind=127.0.0.1"];
  const master = `127.0.0.1:${mPort}.${mGrpc}`;

  const stop = async () => {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const done = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await done;
      }),
    );
    // The binary is extracted per process (see seaweedfsBinary); only the verified archive is kept.
    await cleanup(root, exe);
  };

  launch("master", [
    "master",
    ...host,
    `-port=${mPort}`,
    `-port.grpc=${mGrpc}`,
    `-mdir=${join(root, "master")}`,
    "-peers=none",
    "-volumeSizeLimitMB=128",
    "-telemetry=false",
  ]);
  launch("volume", [
    "volume",
    ...host,
    `-port=${vPort}`,
    `-port.grpc=${vGrpc}`,
    `-dir=${join(root, "volume")}`,
    `-master=${master}`,
    "-max=200",
  ]);
  launch("filer", [
    "filer",
    ...host,
    `-port=${fPort}`,
    `-port.grpc=${fGrpc}`,
    `-master=${master}`,
    `-defaultStoreDir=${join(root, "filer")}`,
    `-localSocket=${join(root, "filer.sock")}`,
    "-s3",
    `-s3.port=${sPort}`,
    `-s3.port.grpc=${sGrpc}`,
    "-s3.port.iceberg=0",
    "-s3.port.lance=0",
    `-s3.localSocket=${join(root, "s3.sock")}`,
    `-s3.config=${configPath}`,
  ]);

  // The S3 port answers once the gateway is up; a volume must also have joined the master before
  // a write can be assigned a file id.
  const ready = async () => {
    await fetch(endpoint, { signal: AbortSignal.timeout(1000) });
    const assigned = await fetch(`http://127.0.0.1:${mPort}/dir/assign`, {
      signal: AbortSignal.timeout(2000),
    });
    const body = (await assigned.json()) as { fid?: string };
    if (!body.fid) throw new Error("no volume yet");
  };
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (exited) {
      await stop();
      throw new Error(`seaweedfs ${exited}\n${output}`);
    }
    try {
      await ready();
      break;
    } catch {
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`seaweedfs did not answer within 60 s\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  return { endpoint, accessKey, secretKey, stop };
}
