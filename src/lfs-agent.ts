import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import {
  type BlobStore,
  type CredentialSource,
  isStoreError,
  openBlobStore,
  type StoreErrorKind,
} from "./blob-store.ts";

const run = promisify(execFile);
const PROGRESS_EVERY_MS = 100;

/** Answers from the variables each vendor's own tools read, else the platform identity. */
export const environmentCredentials: CredentialSource = {
  name: "environment",
  async resolve({ scheme }) {
    const env = process.env;
    if (scheme === "s3") {
      const { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret } = env;
      if (id && secret) {
        return { kind: "key", id, secret, sessionToken: env.AWS_SESSION_TOKEN || undefined };
      }
      if (env.AWS_PROFILE) return { kind: "profile", profile: env.AWS_PROFILE };
    }
    if (scheme === "az") {
      if (env.AZURE_STORAGE_KEY) return { kind: "accountKey", accountKey: env.AZURE_STORAGE_KEY };
      if (env.AZURE_STORAGE_SAS_TOKEN) return { kind: "sas", token: env.AZURE_STORAGE_SAS_TOKEN };
    }
    if (scheme === "vercel-blob" && env.BLOB_READ_WRITE_TOKEN)
      return { kind: "bearer", token: env.BLOB_READ_WRITE_TOKEN.trim() };
    return { kind: "identity" };
  },
};

// Git LFS prints the code beside the message; HTTP statuses are the numbers its users know.
const CODES: Partial<Record<StoreErrorKind, number>> = {
  invalid_input: 400,
  unauthenticated: 401,
  credential_failed: 401,
  expired: 401,
  forbidden: 403,
  not_found: 404,
  hash_mismatch: 422,
  unsupported: 501,
  unavailable: 503,
};

function failure(error: unknown): { code: number; message: string } {
  if (isStoreError(error)) {
    return { code: CODES[error.kind] ?? 500, message: `${error.kind}: ${error.message}` };
  }
  return { code: 500, message: error instanceof Error ? error.message : String(error) };
}

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** Passes chunks through and reports them to Git LFS, a few times a second and at the end. */
function reported(oid: string, stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let bytesSoFar = 0;
  let sent = 0;
  let last = Date.now();
  const report = () => {
    if (bytesSoFar === sent) return;
    send({ event: "progress", oid, bytesSoFar, bytesSinceLast: bytesSoFar - sent });
    sent = bytesSoFar;
    last = Date.now();
  };
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytesSoFar += chunk.length;
        if (Date.now() - last >= PROGRESS_EVERY_MS) report();
        controller.enqueue(chunk);
      },
      flush: report,
    }),
  );
}

async function upload(store: BlobStore, oid: string, size: number, path: string): Promise<void> {
  // A push also names objects the store already holds. A key that may not look can still write.
  if (await store.has(oid).catch(() => false)) return;
  const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
  await store.putStream(oid, reported(oid, body), { size });
}

/** Where Git LFS keeps partial files: it renames a download from there into its own storage. */
async function tempFolder(): Promise<string> {
  const { stdout } = await run("git", ["lfs", "env"]);
  const dir = stdout.match(/^TempDir=(.+?)\r?$/m)?.[1];
  if (!dir) throw new Error("git lfs env names no TempDir");
  await mkdir(dir, { recursive: true });
  return dir;
}

async function download(store: BlobStore, oid: string, dir: string): Promise<string> {
  const path = join(dir, `grovestore-${randomUUID()}`);
  try {
    const stream = reported(oid, await store.getStream(oid));
    await pipeline(
      Readable.fromWeb(stream as NodeReadableStream<Uint8Array>),
      createWriteStream(path, { flags: "wx" }),
    );
    return path;
  } catch (error) {
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

interface Request {
  event: "init" | "upload" | "download" | "terminate";
  operation?: "upload" | "download";
  oid: string;
  size: number;
  path: string;
}

/** Serves the Git LFS custom transfer protocol on stdin and stdout until `terminate`. */
export async function runLfsAgent(uri: string): Promise<void> {
  let store: BlobStore | undefined;
  let dir = "";
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() === "") continue;
    const request = JSON.parse(line) as Request;
    const { event, oid } = request;
    if (event === "terminate") return;
    try {
      if (event === "init") {
        store = await openBlobStore(uri, { credentialSources: [environmentCredentials] });
        if (request.operation === "download") dir = await tempFolder();
        send({});
        continue;
      }
      if (!store) throw new Error(`Git LFS sent ${event} before init`);
      if (event === "upload") {
        await upload(store, oid, request.size, request.path);
        send({ event: "complete", oid });
      } else if (event === "download") {
        send({ event: "complete", oid, path: await download(store, oid, dir) });
      } else {
        throw new Error(`Git LFS sent an unknown event: ${String(event)}`);
      }
    } catch (error) {
      send(
        event === "init"
          ? { error: failure(error) }
          : { event: "complete", oid, error: failure(error) },
      );
    }
  }
}
