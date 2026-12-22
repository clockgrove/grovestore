import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { cleanup, tempDir } from "./fixture.ts";

export interface Azurite {
  /** The Blob service URL, with the account in its path. */
  endpoint: string;
  account: string;
  accountKey: string;
  service: BlobServiceClient;
  stop(): Promise<void>;
}

const START_MS = 60_000;

/** Runs Azurite's Blob service on a free loopback port, with its own account and key, in memory. */
export async function startAzurite(): Promise<Azurite> {
  const account = "emulated";
  const accountKey = randomBytes(64).toString("base64");
  const manifest = createRequire(import.meta.url).resolve("azurite/package.json");
  const dir = await tempDir("azurite");
  const child: ChildProcess = spawn(
    process.execPath,
    [
      join(dirname(manifest), "dist/src/blob/main.js"),
      ...["--blobHost", "127.0.0.1", "--blobPort", "0"],
      ...["--inMemoryPersistence", "--silent", "--disableTelemetry", "--skipApiVersionCheck"],
    ],
    {
      cwd: dir,
      env: { ...process.env, AZURITE_ACCOUNTS: `${account}:${accountKey}` },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await cleanup(dir);
  };
  try {
    const url = await listening(child);
    const endpoint = `${url}/${account}`;
    const service = new BlobServiceClient(
      endpoint,
      new StorageSharedKeyCredential(account, accountKey),
    );
    return { endpoint, account, accountKey, service, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** The URL Azurite prints once it accepts requests. */
function listening(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => fail(new Error(`azurite did not start: ${output}`)), START_MS);
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    const read = (chunk: Buffer) => {
      output += chunk;
      const url = /successfully listen(?:ing|s) (?:on|at) (http:\/\/127\.0\.0\.1:\d+)/i.exec(
        output,
      );
      if (!url?.[1]) return;
      clearTimeout(timer);
      resolve(url[1]);
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.once("error", fail);
    child.once("exit", (code) => fail(new Error(`azurite exited with ${code}: ${output}`)));
  });
}
