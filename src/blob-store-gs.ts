import { AsyncLocalStorage } from "node:async_hooks";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeStream } from "node:stream/web";
import type { GoogleAuth, gaxios } from "google-auth-library";
import {
  type CallOptions,
  bytesStream,
  collect,
  drain,
  type StoreAdapter,
  type StoreErrorKind,
  StoreError,
  type StoreOperation,
  type StreamSource,
} from "./blob-store.ts";

import { SDK_PACKAGES, type SdkPackage, installCommand } from "./sdk.ts";

const ASK_FIRST_BYTES = 5 * 1024 * 1024;

/**
 * Rejects a failed import of `peer` with how to install it. Each import has its own `.catch`, which tells bundlers that
 * the package is optional.
 */
function missing(peer: SdkPackage) {
  return (cause: unknown): never => {
    const { name, version } = peer;
    const install = installCommand([peer]);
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
  };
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
      const { Storage } = await import("@google-cloud/storage").catch(
        missing(SDK_PACKAGES.gs.base[0]),
      );
      const answer = await context.credential({
        accepts: ["serviceAccount", "identity"],
        operations: ["put", "get", "has"],
      });
      if (
        !answer ||
        (answer.kind !== "identity" &&
          (answer.kind !== "serviceAccount" ||
            !answer.projectId ||
            !answer.clientEmail ||
            !answer.privateKey))
      ) {
        throw new StoreError(
          answer ? "credential_failed" : "unauthenticated",
          `The gs store ${store} needs a service account with projectId, clientEmail and privateKey or platform identity; accepted kinds: serviceAccount, identity`,
          {
            details: {
              store,
              operation: "open",
              identity: answer?.identity ?? "anonymous",
              accepts: ["serviceAccount", "identity"],
            },
          },
        );
      }
      const label = answer.identity;
      let identity =
        label ??
        (answer.kind === "serviceAccount" ? answer.clientEmail : "Application Default Credentials");
      const expiresAt = answer.kind === "serviceAccount" ? answer.expiresAt : undefined;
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
      // The SDK's HTTP goes through context.fetch, which watches for idle requests, and ends with the call's signal.
      const calls = new AsyncLocalStorage<AbortSignal>();
      /** Gaxios hands node streams to a fetch and reads node streams from it; context.fetch speaks web streams. */
      async function nodeBodies(input: string | URL | Request, init: RequestInit = {}) {
        const body = init.body as unknown;
        const sent =
          body && typeof body === "object" && "pipe" in body
            ? { ...init, body: Readable.toWeb(body as Readable), duplex: "half" }
            : init;
        const response = await context.fetch(input, sent as RequestInit);
        const raw = response.body;
        if (raw) {
          let node: Readable | undefined;
          Object.defineProperty(response, "body", {
            get: () => (node ??= Readable.fromWeb(raw as NodeStream<Uint8Array>)),
            configurable: true,
          });
        }
        return response;
      }
      function route<T extends GoogleAuth>(auth: T): T {
        const send = auth.request.bind(auth);
        auth.request = (opts: gaxios.GaxiosOptions) => {
          const signal = calls.getStore();
          return send({
            ...opts,
            fetchImplementation: nodeBodies as gaxios.GaxiosOptions["fetchImplementation"],
            signal:
              signal && opts.signal
                ? AbortSignal.any([signal, opts.signal])
                : (signal ?? opts.signal),
          });
        };
        return auth;
      }
      /** Runs `run` so an abort of `signal` ends it and rejects with the signal's reason. */
      async function scoped<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
        if (!signal) return run();
        if (signal.aborted) throw signal.reason;
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        aborted.catch(() => {});
        try {
          return await Promise.race([calls.run(signal, run), aborted]);
        } catch (error) {
          throw signal.aborted ? signal.reason : error;
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
      }
      const options = {
        apiEndpoint,
        retryOptions: { autoRetry: false },
        useAuthWithCustomEndpoint: apiEndpoint !== undefined,
      };
      const restore =
        "Restore Google Application Default Credentials or run gcloud auth application-default login";
      class IdentityFailure extends StoreError {}
      function identityFailure(operation: "open" | "put") {
        return new IdentityFailure(
          operation === "open" ? "credential_failed" : "expired",
          `Google identity unavailable for ${store}. ${restore}`,
          {
            details: { store, operation, identity },
          },
        );
      }
      async function resolveIdentity(operation: "open" | "put") {
        const { GoogleAuth } = await import("google-auth-library").catch(
          missing(SDK_PACKAGES.gs.identity),
        );
        try {
          // The SDK can refresh ADC between the resumable session POST and any PUT.
          // Separate that failure from a storage error with the same HTTP status.
          class UploadAuth extends GoogleAuth {
            override async request<T>(opts: gaxios.GaxiosOptions) {
              if (opts.method === "POST" || opts.method === "PUT") {
                try {
                  if (!(await this.getAccessToken())) throw new Error();
                } catch {
                  throw identityFailure("put");
                }
              }
              return super.request<T>(opts);
            }
          }
          const authClient = new UploadAuth({
            scopes: ["https://www.googleapis.com/auth/devstorage.read_write"],
          });
          const client = await authClient.getClient();
          if (!(await client.getAccessToken()).token) throw new Error();
          const email =
            label ?? (await authClient.getCredentials().catch(() => undefined))?.client_email;
          const storage = new Storage({ ...options, authClient: route(authClient) });
          identity = email ?? "Application Default Credentials";
          return { bucket: storage.bucket(uri.host), client };
        } catch {
          throw identityFailure(operation);
        }
      }
      function withServiceAccount(account: {
        projectId: string;
        clientEmail: string;
        privateKey: string;
      }) {
        const storage = new Storage({
          ...options,
          projectId: account.projectId,
          credentials: { client_email: account.clientEmail, private_key: account.privateKey },
        });
        // A local emulator can authenticate signed requests without a Google token exchange.
        if (apiEndpoint) storage.storageTransport.authClient.useJWTAccessWithScope = true;
        route(storage.storageTransport.authClient);
        return { bucket: storage.bucket(uri.host), client: undefined };
      }
      let session =
        answer.kind === "identity" ? await resolveIdentity("open") : withServiceAccount(answer);
      function file(hash: string, operation: StoreOperation) {
        checkExpiry(operation);
        return session.bucket.file(prefix + hash);
      }
      function fail(operation: StoreOperation, error: unknown) {
        for (let e = error, depth = 0; e && depth < 5; e = (e as Error).cause, depth++) {
          if (e instanceof StoreError) return e;
        }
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
        const hint = session.client && kind === "expired" ? `. ${restore}` : "";
        return new StoreError(
          kind,
          `${operation} on ${store} as ${identity} failed: ${kind}${hint}`,
          {
            details: { store, operation, identity, status },
          },
        );
      }
      async function getStream(hash: string, { signal }: CallOptions = {}) {
        const stream = file(hash, "get").createReadStream({ decompress: false, validation: false });
        const iterator = stream[Symbol.asyncIterator]();
        const stop = () => stream.destroy(signal?.reason);
        signal?.addEventListener("abort", stop, { once: true });
        try {
          // Wait for the response so a missing object rejects getStream itself.
          const first = await scoped(signal, () => iterator.next());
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
                controller.error(signal?.aborted ? signal.reason : fail("get", error));
              }
              if (stream.destroyed) signal?.removeEventListener("abort", stop);
            },
            cancel() {
              signal?.removeEventListener("abort", stop);
              stream.destroy();
            },
          });
        } catch (error) {
          signal?.removeEventListener("abort", stop);
          stream.destroy();
          if (signal?.aborted) throw signal.reason;
          throw fail("get", error);
        }
      }
      /** Whether the bucket holds an object of this size; false when it cannot tell. */
      async function holds(hash: string, size: number, signal?: AbortSignal) {
        try {
          const [metadata] = await scoped(signal, () => file(hash, "put").getMetadata());
          return Number(metadata.size) === size;
        } catch {
          if (signal?.aborted) throw signal.reason;
          return false;
        }
      }
      /** Deletes an unfinished resumable session; the session URI needs no abort signal. */
      async function cancelSession(uri: string) {
        await context
          .fetch(uri, { method: "DELETE", headers: { "Content-Length": "0" } })
          .then((response) => response.body?.cancel())
          .catch(() => {});
      }
      async function upload(
        hash: string,
        source: StreamSource,
        { size, signal }: { size: number; signal?: AbortSignal },
      ) {
        let sessionUri: string | undefined;
        let cancelled = false;
        let writer: ReturnType<ReturnType<typeof file>["createWriteStream"]> | undefined;
        try {
          if (signal?.aborted) throw signal.reason;
          // Ask first for a large blob: a held name is refused only after every byte was sent.
          if (size > ASK_FIRST_BYTES && (await holds(hash, size, signal)))
            return await drain(source());
          // A single streaming request avoids retaining previous chunk requests for retries.
          const target = file(hash, "put").createWriteStream({
            resumable: true,
            preconditionOpts: { ifGenerationMatch: 0 },
            metadata: { contentType: "application/octet-stream" },
          });
          writer = target;
          target.on("uri", (uri: string) => {
            sessionUri = uri;
            if (cancelled) void cancelSession(uri);
          });
          await scoped(signal, () =>
            pipeline(Readable.fromWeb(source() as NodeStream<Uint8Array>), target, {
              ...(signal ? { signal } : {}),
            }),
          );
        } catch (error) {
          writer?.destroy();
          const { status, reason } = gsFailure(error);
          const conflict = status === 412 && reason === "conditionNotMet";
          if (!conflict) {
            cancelled = true;
            if (sessionUri) await cancelSession(sessionUri);
          }
          if (signal?.aborted) throw signal.reason;
          if (conflict) return;
          throw fail("put", error);
        }
      }
      async function put(hash: string, bytes: Uint8Array, options: CallOptions = {}) {
        const source = () => bytesStream(bytes);
        const size = { size: bytes.byteLength, signal: options.signal };
        try {
          return await upload(hash, source, size);
        } catch (error) {
          if (
            error instanceof IdentityFailure ||
            !(error instanceof StoreError) ||
            error.kind !== "expired"
          )
            throw error;
        }
        session = await resolveIdentity("put");
        await upload(hash, source, size);
      }
      return {
        async describe(_options?: CallOptions) {
          const expiry = session.client?.credentials.expiry_date;
          return {
            auth: answer.kind,
            identity,
            expiresAt: expiry == null ? expiresAt : new Date(expiry),
          };
        },
        async has(hash, { signal } = {}) {
          try {
            const [exists] = await scoped(signal, () => file(hash, "has").exists());
            return exists;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("has", error);
          }
        },
        async get(hash, { signal } = {}) {
          return collect(await getStream(hash, { signal }));
        },
        getStream,
        putStream: upload,
        put: session.client ? put : undefined,
      };
    },
  };
}

export const gsAdapter = createGsAdapter();
