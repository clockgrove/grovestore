import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeStream } from "node:stream/web";
import {
  type StoreAdapter,
  type StoreErrorKind,
  StoreError,
  type StoreOperation,
} from "./blob-store.ts";

const name = "@google-cloud/storage";
const version = "9.1.0";
const install = `npm install --save-exact ${name}@${version}`;

async function loadSdk() {
  try {
    return await import("@google-cloud/storage");
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw cause;
    throw new StoreError(
      "unsupported",
      `A gs store needs ${name} ${version}; install it with: ${install}`,
      {
        details: { packages: [{ name, version }], install },
        cause,
      },
    );
  }
}

function parsePrefix(uri: URL) {
  if (
    uri.username ||
    uri.password ||
    uri.port ||
    /[?#]/.test(uri.href) ||
    !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(uri.host)
  ) {
    throw new StoreError(
      "invalid_input",
      "A gs store takes gs://bucket/prefix without credentials, query or fragment",
    );
  }
  try {
    const path = uri.pathname;
    let start = 0;
    let end = path.length;
    while (start < end && path[start] === "/") start++;
    while (end > start && path[end - 1] === "/") end--;
    const prefix = decodeURIComponent(path.slice(start, end));
    return prefix ? `${prefix}/sha256/` : "sha256/";
  } catch {
    throw new StoreError("invalid_input", "A gs store's prefix is not valid percent-encoding");
  }
}

function gsFailure(error: unknown) {
  // ApiError exposes the JSON errors directly, resumable uploads can wrap them in a Gaxios response.
  type Details = { errors?: { reason?: string }[] };
  const e = error as Details & {
    code?: number;
    response?: { status?: number; data?: { error?: Details } };
  };
  const status = e?.response?.status ?? e?.code;
  let reason = (e?.response?.data?.error?.errors ?? e?.errors)?.[0]?.reason;
  // For streaming responses Gaxios puts the JSON body in the error message.
  if (!reason && (status === 401 || status === 412) && error instanceof Error) {
    try {
      reason = JSON.parse(error.message)?.error?.errors?.[0]?.reason;
    } catch {
      // A non-JSON error has only its HTTP status.
    }
  }
  return { status, reason };
}

export function createGsAdapter(apiEndpoint?: string): StoreAdapter {
  return {
    scheme: "gs",
    async open(uri, context) {
      const prefix = parsePrefix(uri);
      const store = uri.href;
      const { Storage } = await loadSdk();
      const answer = await context.credential({
        accepts: ["keys"],
        operations: ["put", "get", "has"],
      });
      if (
        !answer ||
        answer.kind !== "keys" ||
        !("clientEmail" in answer) ||
        !answer.projectId ||
        !answer.clientEmail ||
        !answer.privateKey
      ) {
        throw new StoreError(
          answer ? "credential_failed" : "unauthenticated",
          `The gs store ${store} needs a service account with projectId, clientEmail and privateKey; accepted kinds: keys`,
          {
            details: {
              store,
              operation: "open",
              identity: answer?.identity ?? "anonymous",
              accepts: ["keys"],
            },
          },
        );
      }
      const identity = answer.identity ?? answer.clientEmail;
      const expiresAt = answer.expiresAt;
      function checkExpiry(operation: StoreOperation | "open") {
        if (expiresAt && expiresAt.getTime() <= Date.now()) {
          throw new StoreError(
            "expired",
            `The credential for ${store} has expired (${operation} as ${identity})`,
            {
              details: { store, operation, identity },
            },
          );
        }
      }
      checkExpiry("open");
      const client = new Storage({
        apiEndpoint,
        retryOptions: { autoRetry: false },
        projectId: answer.projectId,
        useAuthWithCustomEndpoint: apiEndpoint !== undefined,
        credentials: { client_email: answer.clientEmail, private_key: answer.privateKey },
      });
      // A local emulator can authenticate signed requests without a Google token exchange.
      if (apiEndpoint) client.storageTransport.authClient.useJWTAccessWithScope = true;
      const bucket = client.bucket(uri.host);
      function file(hash: string, operation: StoreOperation) {
        checkExpiry(operation);
        return bucket.file(prefix + hash);
      }
      function fail(operation: StoreOperation, error: unknown) {
        if (error instanceof StoreError) return error;
        const { status, reason } = gsFailure(error);
        const kind: StoreErrorKind =
          status === 404
            ? "not_found"
            : status === 403
              ? "forbidden"
              : status === 401
                ? reason === "required"
                  ? "unauthenticated"
                  : "expired"
                : "unavailable";
        return new StoreError(kind, `${operation} on ${store} as ${identity} failed: ${kind}`, {
          details: { store, operation, identity, status },
        });
      }
      async function getStream(hash: string) {
        const stream = file(hash, "get").createReadStream({ decompress: false, validation: false });
        const iterator = stream[Symbol.asyncIterator]();
        try {
          // Wait for the response so a missing object rejects getStream itself.
          const first = await iterator.next();
          return new ReadableStream<Uint8Array>({
            start(controller) {
              if (first.done) controller.close();
              else controller.enqueue(first.value);
            },
            async pull(controller) {
              try {
                const next = await iterator.next();
                if (next.done) controller.close();
                else controller.enqueue(next.value);
              } catch (error) {
                controller.error(fail("get", error));
              }
            },
            cancel() {
              stream.destroy();
            },
          });
        } catch (error) {
          throw fail("get", error);
        }
      }
      return {
        async describe() {
          return { auth: "keys", identity, expiresAt };
        },
        async has(hash) {
          try {
            const [exists] = await file(hash, "has").exists();
            return exists;
          } catch (error) {
            throw fail("has", error);
          }
        },
        async get(hash) {
          return new Uint8Array(await new Response(await getStream(hash)).arrayBuffer());
        },
        getStream,
        async putStream(hash, source) {
          try {
            // A single streaming request avoids retaining previous chunk requests for retries.
            const writer = file(hash, "put").createWriteStream({
              resumable: true,
              preconditionOpts: { ifGenerationMatch: 0 },
              metadata: { contentType: "application/octet-stream" },
            });
            await pipeline(Readable.fromWeb(source() as NodeStream<Uint8Array>), writer);
          } catch (error) {
            const { status, reason } = gsFailure(error);
            if (status === 412 && reason === "conditionNotMet") return;
            throw fail("put", error);
          }
        },
      };
    },
  };
}

export const gsAdapter = createGsAdapter();
