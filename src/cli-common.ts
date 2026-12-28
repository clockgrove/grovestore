import { type BlobStore, isStoreError, openBlobStore } from "./blob-store.ts";
import { StoreError } from "./core.ts";
import { environmentCredentials } from "./lfs-agent.ts";

export const EXIT_DONE = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOT_FOUND = 3;
export const EXIT_AMBIGUOUS = 4;
export const EXIT_NOT_DONE = 5;

/** The Git LFS commands' usage, as it was before the file commands came. */
export const LFS_USAGE = `usage:
  grovestore lfs setup <store-uri>   keep this clone's Git LFS objects in the store
  grovestore lfs repair              point this clone at the Node and grovestore running now
  grovestore lfs remove              undo setup in this clone
  grovestore lfs agent <store-uri>   the transfer agent Git LFS runs`;

export const USAGE = `${LFS_USAGE}
  grovestore put <store-uri> <name> [<path>|-] [--type <content-type>] [--compress] [--expires <date>] [--replace]
  grovestore get <store-uri> <name|id> [<path>|-]
  grovestore ls <store-uri> [<prefix>]
  grovestore find <store-uri> <pattern>
  grovestore stat <store-uri> <name|id>
  grovestore cp <store-uri> <name|id> <new-name>
  grovestore mv <store-uri> <name|id> <new-name> [--yes]
  grovestore rm <store-uri> <name|id> [--yes]
  grovestore share <store-uri> <name|id> [--expires-in <seconds>]
  grovestore sync <source-uri> <target-uri> [--mirror] [--allow-empty-source] [--yes]
  grovestore import <store-uri> <prefix> [--dry-run]
  grovestore sweep <store-uri> [--check-markers] [--keep-written-within-ms <n>] [--from <hex>] [--before <hex>] [--after <hash>] [--yes]
  grovestore mcp <store-uri> [--allow-put] [--allow-share] [--allow-remove] [--max-output-bytes <n>] [--max-share-expires-in <s>]   serve the agent tools over stdio
options on the file commands: --json prints JSON Lines; --yes carries out a change that is otherwise only shown
exit codes: 0 done, 1 the store or call failed, 2 usage, 3 not found, 4 a name several files share (nothing changed), 5 a change was shown and not made (rerun with --yes)`;

const SECRET_VARIABLES = [
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AZURE_STORAGE_KEY",
  "AZURE_STORAGE_SAS_TOKEN",
  "BLOB_READ_WRITE_TOKEN",
  "VERCEL_OIDC_TOKEN",
];

/** Hides the credentials of the environment and a URI's `user:pass@` in text meant for output. */
export function redact(text: string): string {
  let out = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1[redacted]@");
  for (const name of SECRET_VARIABLES) {
    // The Vercel token is used without the whitespace around it, such as a mounted secret file's last newline.
    const value = process.env[name]?.trim();
    if (!value) continue;
    // A value in a URL's query is percent-encoded: hide that form too.
    for (const form of new Set([value, encodeURIComponent(value)]))
      out = out.split(form).join("[redacted]");
  }
  return out;
}

/**
 * Refuses a share link that would carry a credential: one of the environment, or the session token of an S3 link
 * signed with temporary keys, wherever they came from. The link is printed whole, so it must hold no secret.
 */
export function refuseCredentialLink(url: string): void {
  const sessionToken = [...new URL(url).searchParams.keys()].some(
    (name) => name.toLowerCase() === "x-amz-security-token",
  );
  if (sessionToken || redact(url) !== url)
    throw new StoreError(
      "unsupported",
      "The share link would carry a credential (a session token or key); share with credentials that need none in the link",
      { details: { operation: "share" } },
    );
}

/** Opens a store with the environment's credential sources. */
export function openStore(uri: string): Promise<BlobStore> {
  return openBlobStore(uri, { credentialSources: [environmentCredentials] });
}

/** The one stderr line of a failure. */
export function errorLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redact(`grovestore: ${isStoreError(error) ? `${error.kind}: ` : ""}${message}`);
}

/** The reader of the output has gone: stop quietly. */
export class ClosedPipe extends Error {}

/** Ends a command with this exit code. */
export class Exit extends Error {
  code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** A closed stdout or stderr fails the write that hit it rather than the process. */
export function quietPipes(): void {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
}

function write(stream: NodeJS.WriteStream, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(data, (error) => {
      if (!error) return resolve();
      reject(
        (error as NodeJS.ErrnoException).code === "EPIPE" ? new ClosedPipe("closed pipe") : error,
      );
    });
  });
}

/** One line to stdout, redacted. */
export const writeLine = (line: string) => write(process.stdout, `${redact(line)}\n`);
/** One line to stderr, redacted. */
export const writeError = (line: string) => write(process.stderr, `${redact(line)}\n`);
/** Raw bytes to stdout, not redacted. */
export const writeBytes = (bytes: Uint8Array) => write(process.stdout, bytes);
