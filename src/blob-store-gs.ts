import { storeAddress } from "./blob-store-address.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomInt } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { ReadableStream as NodeStream } from "node:stream/web";
import type { GoogleAuth, gaxios } from "google-auth-library";
import {
  ABORT_SETTLE_MS,
  type CallOptions,
  type PartUpload,
  type PutOptions,
  type StoredPart,
  bytesStream,
  checkRemoveCondition,
  collect,
  type ByteRange,
  DEFAULT_IDLE_TIMEOUT_MS,
  drain,
  type RangeRead,
  type StoreAdapter,
  type StoreErrorKind,
  StoreError,
  type StoreOperation,
  type StreamSource,
  type WriteIdentity,
} from "./blob-store.ts";
import { REFRESH_HELD } from "./blob-store-core.ts";
import type { Original, OriginalStore, RecordStore } from "./blob-store-core.ts";

import { missingPackage, uploadParts } from "./blob-store-cloud.ts";
import { SDK_PACKAGES } from "./sdk.ts";

const ASK_FIRST_BYTES = 5 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
/** Waits before each retry of a call Google Cloud answered with a transient failure. */
const RETRY_WAITS_MS = [200, 1000];
/**
 * GCS requires every part but the last to be a multiple of 256 KiB. Sending one bounded request per part keeps
 * a fetch that holds a streamed body for the whole request from holding the blob; 4 MiB keeps the in-flight
 * bytes within 8 MiB.
 */
const PART_BYTES = 4 * 1024 * 1024;

const CACHE_CONTROL_OPTION = "cacheControl=immutable";
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function parseUri(uri: URL) {
  if (
    uri.username ||
    uri.password ||
    uri.port ||
    uri.href.includes("#") ||
    (uri.href.includes("?") && !uri.href.endsWith(`?${CACHE_CONTROL_OPTION}`)) ||
    !/^[a-z0-9][a-z0-9._-]*[a-z0-9]$/.test(uri.host)
  ) {
    throw new StoreError(
      "invalid_input",
      "A gs store takes gs://bucket/prefix with the one option cacheControl=immutable, without credentials or fragment",
    );
  }
  try {
    return {
      ...storeAddress(uri),
      cacheControl: uri.href.endsWith(`?${CACHE_CONTROL_OPTION}`)
        ? IMMUTABLE_CACHE_CONTROL
        : undefined,
    };
  } catch {
    throw new StoreError("invalid_input", "A gs store's prefix is not valid percent-encoding");
  }
}

function retryable(status: number | undefined) {
  return (
    status !== undefined && (status === 408 || status === 429 || (status >= 500 && status <= 599))
  );
}

const DROPPED_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
]);

/** True when the connection failed before any answer; a StoreError in the chain (idle timeout, identity) is never one. */
function dropped(error: unknown) {
  for (let e = error, depth = 0; e && depth < 6; e = (e as Error).cause, depth++) {
    if (e instanceof StoreError) return false;
    if (DROPPED_CODES.has((e as { code?: string }).code as string)) return true;
  }
  return false;
}

async function backoff(attempt: number, signal: AbortSignal | undefined) {
  const ms = RETRY_WAITS_MS[attempt] as number;
  try {
    await sleep(ms * (0.5 + Math.random() / 2), undefined, signal ? { signal } : undefined);
  } catch (error) {
    throw signal?.aborted ? signal.reason : error;
  }
}

/** Runs `run`, trying again after a transient HTTP failure or a connection dropped before an answer until RETRY_WAITS_MS is used up. */
async function retrying<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (
        signal?.aborted ||
        attempt >= RETRY_WAITS_MS.length ||
        !(retryable(gsFailure(error).status) || dropped(error))
      )
        throw error;
      await backoff(attempt, signal);
    }
  }
}

function gsFailure(error: unknown) {
  // ApiError exposes the JSON errors directly, resumable uploads can wrap them in a Gaxios response.
  type Details = { errors?: { reason?: string }[] };
  const e = error as Details & {
    code?: number;
    response?: { status?: number; data?: { error?: Details } };
  };
  let status = e?.response?.status ?? (typeof e?.code === "number" ? e.code : undefined);
  // A resumable upload that ran out of retries reports its last response's status only in the message.
  if (status === undefined && error instanceof Error)
    status =
      Number(/^Retry limit exceeded - status: (\d{3})\b/.exec(error.message)?.[1]) || undefined;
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

export function createGsAdapter(apiEndpoint?: string, signingEndpoint?: string): StoreAdapter {
  return {
    scheme: "gs",
    async open(uri, context) {
      const { bucket, blobRoot: prefix, metadataRoot, cacheControl } = parseUri(uri);
      const store = uri.href;
      const { Storage } = await import("@google-cloud/storage").catch(
        missingPackage("gs", SDK_PACKAGES.gs.base[0]),
      );
      const answer = await context.credential({
        accepts: ["serviceAccount", "identity"],
        operations: ["put", "get", "has", "list", "remove", "share"],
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
      /** The fetch gaxios uses itself, which honours `agent` (HTTPS_PROXY, mTLS); undici ignores it. */
      let gaxiosFetch: Promise<typeof fetch | undefined> | undefined;
      function agentFetch() {
        gaxiosFetch ??= (async () => {
          try {
            const storage = createRequire(
              createRequire(import.meta.url).resolve("@google-cloud/storage"),
            );
            const from = (base: string, name: string) => createRequire(base).resolve(name);
            const gaxiosPath = (() => {
              try {
                return from(from(storage.resolve("."), "google-auth-library"), "gaxios");
              } catch {
                return from(storage.resolve("."), "gaxios");
              }
            })();
            const found = from(gaxiosPath, "node-fetch");
            return (await import(pathToFileURL(found).href)).default as typeof fetch;
          } catch {
            return undefined;
          }
        })();
        return gaxiosFetch;
      }
      /**
       * Sends through gaxios's own fetch so the agent is used, failing the request when it waits `idleTimeoutMs` for
       * request body bytes, response headers or response body bytes.
       */
      async function throughAgent(
        base: typeof fetch,
        input: string | URL | Request,
        init: RequestInit,
      ) {
        const ms = context.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
        const controller = new AbortController();
        const outer = init.signal ?? undefined;
        const forward = () => controller.abort(outer?.reason);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = () => clearTimeout(timer);
        const arm = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            controller.abort(
              new StoreError("unavailable", `The store sent or took no bytes for ${ms} ms`, {
                details: { timeoutMs: ms },
              }),
            );
          }, ms);
        };
        const finish = () => {
          stop();
          outer?.removeEventListener("abort", forward);
        };
        if (outer?.aborted) forward();
        else outer?.addEventListener("abort", forward, { once: true });
        const failure = (error: unknown) =>
          controller.signal.aborted ? controller.signal.reason : error;
        async function* watch(chunks: AsyncIterable<unknown>, onEnd: () => void) {
          const iterator = chunks[Symbol.asyncIterator]();
          try {
            for (;;) {
              arm();
              let result: IteratorResult<unknown>;
              try {
                result = await iterator.next();
              } catch (error) {
                throw failure(error);
              }
              if (result.done) return;
              stop();
              yield result.value;
            }
          } finally {
            onEnd();
            await iterator.return?.();
          }
        }
        const sent = init.body as unknown;
        const body =
          sent && typeof sent === "object" && "pipe" in sent
            ? Readable.from(
                watch(sent as Readable, () => {}),
                { objectMode: false },
              )
            : sent;
        let response: Response;
        try {
          arm();
          response = await base(input, {
            ...init,
            body,
            signal: controller.signal,
          } as RequestInit);
        } catch (error) {
          finish();
          throw failure(error);
        }
        stop();
        if (!response.body) {
          finish();
          return response;
        }
        const watched = Readable.from(watch(response.body as unknown as Readable, finish), {
          objectMode: false,
        });
        const whole = async () => Buffer.concat(await watched.toArray());
        Object.defineProperties(response, {
          body: { get: () => watched, configurable: true },
          text: { value: async () => (await whole()).toString("utf8"), configurable: true },
          json: {
            value: async () => JSON.parse((await whole()).toString("utf8")),
            configurable: true,
          },
          arrayBuffer: {
            value: async () => {
              const bytes = await whole();
              return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            },
            configurable: true,
          },
        });
        return response;
      }
      /** Gaxios hands node streams to a fetch and reads node streams from it; context.fetch speaks web streams. */
      async function nodeBodies(input: string | URL | Request, init: RequestInit = {}) {
        if ((init as { agent?: unknown }).agent) {
          const base = await agentFetch();
          if (base) return throughAgent(base, input, init);
        }
        const body = init.body as unknown;
        const sent =
          body && typeof body === "object" && "pipe" in body
            ? { ...init, body: Readable.toWeb(body as Readable), duplex: "half" }
            : init;
        const response = await context.fetch(input, sent as RequestInit);
        // A stored part is answered 308 with no body. fetch takes it for a redirect and drops the connection, so
        // reading that body can fail after the part was stored.
        if (response.status === 308) {
          void response.body?.cancel().catch(() => {});
          return new Response(null, { status: 308, headers: response.headers });
        }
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
      /** The SDK rewraps a signing failure as a SigningError with only the message; each share keeps the raw one here. */
      const signing = new AsyncLocalStorage<{ error?: unknown }>();
      function route<T extends GoogleAuth>(auth: T): T {
        const sign = auth.sign.bind(auth);
        auth.sign = async (data: string, endpoint?: string) => {
          try {
            return await sign(data, endpoint);
          } catch (error) {
            const slot = signing.getStore();
            if (slot) slot.error = error;
            throw error;
          }
        };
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
          missingPackage("gs", SDK_PACKAGES.gs.identity),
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
          return { bucket: storage.bucket(bucket), client };
        } catch {
          throw identityFailure(operation);
        }
      }
      function withServiceAccount(account: {
        projectId: string;
        clientEmail: string;
        privateKey: string;
      }) {
        const storage = new Storage({ ...options, projectId: account.projectId });
        const auth = storage.storageTransport.authClient;
        // Let Storage create the signer with its default scopes without the deprecated credentials option.
        auth.jsonContent = { client_email: account.clientEmail, private_key: account.privateKey };
        // A local emulator can authenticate signed requests without a Google token exchange.
        if (apiEndpoint) auth.useJWTAccessWithScope = true;
        route(auth);
        return { bucket: storage.bucket(bucket), client: undefined };
      }
      let session =
        answer.kind === "identity" ? await resolveIdentity("open") : withServiceAccount(answer);
      function file(hash: string, operation: StoreOperation) {
        checkExpiry(operation);
        return session.bucket.file(prefix + hash);
      }
      const droppedFailures = new WeakSet<StoreError>();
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
        const failure = new StoreError(
          kind,
          `${operation} on ${store} as ${identity} failed: ${kind}${hint}`,
          {
            details: { store, operation, identity, status },
          },
        );
        if (dropped(error)) droppedFailures.add(failure);
        return failure;
      }
      async function open(
        hash: string,
        options: { start?: number; end?: number },
        signal: AbortSignal | undefined,
        target = file(hash, "get"),
      ) {
        const stream = target.createReadStream({
          ...options,
          decompress: false,
          validation: false,
        });
        let status = 0;
        stream.on("response", (response: { status?: number }) => {
          status = response.status ?? 0;
        });
        const iterator = stream[Symbol.asyncIterator]();
        const stop = () => stream.destroy(signal?.reason);
        signal?.addEventListener("abort", stop, { once: true });
        try {
          // Wait for the response so a missing object rejects the open itself.
          const first = await scoped(signal, () => iterator.next());
          return {
            status,
            body: new ReadableStream<Uint8Array>({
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
            }),
          };
        } catch (error) {
          signal?.removeEventListener("abort", stop);
          stream.destroy();
          throw error;
        }
      }
      async function getStream(hash: string, { signal }: CallOptions = {}) {
        try {
          return (await retrying(signal, () => open(hash, {}, signal))).body;
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          throw fail("get", error);
        }
      }
      async function getRange(
        hash: string,
        { offset, length }: ByteRange,
        { signal }: CallOptions = {},
      ): Promise<RangeRead> {
        try {
          const end = length === undefined ? undefined : offset + length - 1;
          const { status, body } = await retrying(signal, () =>
            open(hash, { start: offset, end }, signal),
          );
          return { stream: body, start: status === 200 ? 0 : offset };
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (gsFailure(error).status === 416)
            return { stream: new Blob([]).stream(), start: offset };
          throw fail("get", error);
        }
      }
      function writeIdentity(
        metadata: { updated?: unknown; generation?: unknown },
        operation: StoreOperation,
      ): WriteIdentity {
        const modifiedAt = Date.parse(String(metadata.updated));
        const generation = String(metadata.generation ?? "");
        if (!Number.isFinite(modifiedAt) || !/^\d+$/.test(generation)) {
          throw fail(operation, new Error("The store returned no usable write identity"));
        }
        return { modifiedAt, generation };
      }
      async function* objects(signal: AbortSignal | undefined, after?: string) {
        let pageToken: string | undefined;
        do {
          if (signal?.aborted) throw signal.reason;
          let files: { name: string; metadata: Record<string, unknown> }[];
          try {
            checkExpiry("list");
            const [found, next] = await retrying(signal, () =>
              scoped(signal, () =>
                session.bucket.getFiles({
                  prefix,
                  autoPaginate: false,
                  pageToken,
                  ...(after === undefined ? {} : { startOffset: `${prefix}${after}` }),
                }),
              ),
            );
            files = found;
            pageToken = (next as { pageToken?: string } | null | undefined)?.pageToken;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("list", error);
          }
          for (const item of files) {
            const hash = item.name.slice(prefix.length);
            if (
              item.name.startsWith(prefix) &&
              HASH.test(hash) &&
              (after === undefined || hash > after)
            )
              yield { hash, metadata: item.metadata };
          }
        } while (pageToken !== undefined);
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
      /**
       * Deletes an unfinished resumable session. The session URI is its own credential, so the DELETE goes through
       * the auth client's gaxios transport without a token, the way the SDK's requests go: gaxios sets the proxy or
       * mTLS `agent` and nodeBodies sends it through gaxios's own fetch. It gets ABORT_SETTLE_MS; GCS also expires
       * an unused session after a week. A session that could not be cancelled is left to that expiry.
       */
      async function cancelSession(uri: string) {
        try {
          const transporter =
            session.client?.transporter ??
            (await session.bucket.storage.storageTransport.authClient.getClient()).transporter;
          await transporter.request({
            url: uri,
            method: "DELETE",
            headers: { "Content-Length": "0" },
            fetchImplementation: nodeBodies as gaxios.GaxiosOptions["fetchImplementation"],
            validateStatus: () => true,
            retry: false,
            signal: AbortSignal.timeout(ABORT_SETTLE_MS),
          });
        } catch {
          // Best effort: the call already failed or was aborted, and that is what it reports.
        }
      }
      /** Makes a held object's `updated` current with a metadata patch, which adds no generation; false when it is gone. */
      async function refreshHeld(hash: string, signal?: AbortSignal) {
        try {
          await scoped(signal, () =>
            file(hash, "put").setMetadata({
              metadata: { "grovestore-refreshed": new Date().toISOString() },
            }),
          );
          return true;
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (gsFailure(error).status === 404) return false;
          throw fail("put", error);
        }
      }
      // A failed buffered part has already used its retries. Do not replay the whole upload too.
      const failedParts = new WeakSet<StoreError>();
      async function retryPart(signal: AbortSignal | undefined, send: () => Promise<void>) {
        try {
          await retrying(signal, send);
        } catch (error) {
          // Leave precondition failures intact for the held-object path.
          if (!retryable(gsFailure(error).status) && !dropped(error)) throw error;
          const failure = fail("put", error);
          failedParts.add(failure);
          throw failure;
        }
      }
      async function sendBufferedPart(
        uri: string,
        buffers: Uint8Array[],
        offset: number,
        signal?: AbortSignal,
      ) {
        const end = offset + PART_BYTES - 1;
        await retryPart(signal, async () => {
          const response = await scoped(signal, () =>
            session.bucket.storage.storageTransport.authClient.request({
              url: uri,
              method: "PUT",
              headers: {
                "Content-Length": String(PART_BYTES),
                "Content-Range": `bytes ${offset}-${end}/*`,
                "Content-Type": "application/octet-stream",
              },
              data: Readable.from(buffers, { objectMode: false }),
              validateStatus: (status) => status === 308,
              retry: false,
            }),
          );
          if (response.headers.get("range") !== `bytes=0-${end}`)
            throw new Error("Google Cloud did not acknowledge the full upload part");
        });
      }
      async function uploadOnce(
        hash: string,
        source: StreamSource,
        options: { size: number; signal?: AbortSignal; refresh?: boolean },
      ): Promise<"held" | undefined> {
        const first = await transfer(hash, source, options);
        if (first !== "gone") return first;
        await transfer(hash, source, { ...options, refresh: false });
      }
      async function transfer(
        hash: string,
        source: StreamSource,
        { size, signal, refresh }: { size: number; signal?: AbortSignal; refresh?: boolean },
      ): Promise<"gone" | "held" | undefined> {
        let sessionUri: string | undefined;
        let cancelled = false;
        let writer: ReturnType<ReturnType<typeof file>["createWriteStream"]> | undefined;
        try {
          if (signal?.aborted) throw signal.reason;
          // Ask first for a large blob: a held name is refused only after every byte was sent.
          if (size > ASK_FIRST_BYTES && (await holds(hash, size, signal))) {
            if (refresh && !(await refreshHeld(hash, signal))) return "gone";
            await drain(source());
            return "held";
          }
          let sent = 0;
          const options = {
            preconditionOpts: { ifGenerationMatch: 0 },
            metadata: {
              contentType: "application/octet-stream",
              ...(cacheControl ? { cacheControl } : {}),
            },
          };
          const crc = session.bucket.crc32cGenerator();
          for await (const { buffers, last } of uploadParts(source(), PART_BYTES)) {
            const object = file(hash, "put");
            // The SDK's partial writer can finish before its request fails. Await the
            // range acknowledgement while even a one-shot source can replay this part.
            if (!last) {
              if (!sessionUri) {
                await scoped(signal, async () => {
                  [sessionUri] = await object.createResumableUpload(options);
                  if (cancelled) void cancelSession(sessionUri);
                });
              }
              await sendBufferedPart(sessionUri!, buffers, sent, signal);
              for (const buffer of buffers)
                crc.update(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength));
              sent += PART_BYTES;
              continue;
            }
            const sendFinal = async () => {
              const target = object.createWriteStream({
                ...options,
                resumable: true,
                ...(sessionUri
                  ? { uri: sessionUri, offset: sent, resumeCRC32C: crc.toString() }
                  : {}),
              });
              writer = target;
              target.on("uri", (uri: string) => {
                sessionUri = uri;
                if (cancelled) void cancelSession(uri);
              });
              await scoped(signal, () =>
                pipeline(Readable.from(buffers, { objectMode: false }), target, {
                  ...(signal ? { signal } : {}),
                }),
              );
            };
            if (!sessionUri) {
              await sendFinal();
              continue;
            }
            await retryPart(signal, async () => {
              try {
                await sendFinal();
              } catch (error) {
                // A dropped final response may hide a successful commit.
                if (dropped(error) && (await holds(hash, size, signal))) return;
                throw error;
              }
            });
          }
        } catch (error) {
          writer?.destroy();
          const { status, reason } = gsFailure(error);
          const conflict = status === 412 && reason === "conditionNotMet";
          // The final request may have committed before the abort landed; the call then succeeded.
          if (
            signal?.aborted &&
            !conflict &&
            (await holds(hash, size, AbortSignal.timeout(ABORT_SETTLE_MS)).catch(() => false))
          )
            return;
          if (!conflict) {
            cancelled = true;
            if (sessionUri) await cancelSession(sessionUri);
          }
          if (signal?.aborted) throw signal.reason;
          if (conflict) {
            if (refresh && !(await refreshHeld(hash, signal))) return "gone";
            return "held";
          }
          throw fail("put", error);
        }
      }
      async function upload(
        hash: string,
        source: StreamSource,
        options: { size: number; signal?: AbortSignal; refresh?: boolean },
      ) {
        let current = source;
        for (let attempt = 0; ; attempt++) {
          try {
            return await uploadOnce(hash, current, options);
          } catch (error) {
            if (
              !(error instanceof StoreError) ||
              error instanceof IdentityFailure ||
              failedParts.has(error) ||
              error.kind !== "unavailable" ||
              !(
                retryable((error.details as { status?: number } | undefined)?.status) ||
                droppedFailures.has(error)
              ) ||
              options.signal?.aborted ||
              attempt >= RETRY_WAITS_MS.length
            )
              throw error;
            await backoff(attempt, options.signal);
            let opened: ReturnType<StreamSource>;
            try {
              opened = source();
            } catch {
              // The body cannot be read again, but the lost answer may be of a stored object.
              if (
                droppedFailures.has(error) &&
                (await holds(hash, options.size, options.signal).catch(() => false))
              )
                return;
              if (options.signal?.aborted) throw options.signal.reason;
              throw error;
            }
            current = () => opened;
          }
        }
      }
      async function put(hash: string, bytes: Uint8Array, options: PutOptions = {}) {
        const source = () => bytesStream(bytes);
        const size = {
          size: bytes.byteLength,
          signal: options.signal,
          ...(options.refresh ? { refresh: true } : {}),
        };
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
        return upload(hash, source, size);
      }
      const PART_DIGITS = 5;
      const partsPrefix = (hash: string, id: string) => `${prefix}.parts/${hash}/${id}/`;
      /** Runs a part call, resolving the platform identity again once when it expired, as put does. */
      async function renewing<T>(run: () => Promise<T>): Promise<T> {
        try {
          return await run();
        } catch (error) {
          if (
            error instanceof IdentityFailure ||
            !(error instanceof StoreError) ||
            error.kind !== "expired" ||
            !session.client
          )
            throw error;
        }
        session = await resolveIdentity("put");
        return run();
      }
      async function partFiles(hash: string, id: string, signal: AbortSignal | undefined) {
        const found: { name: string; metadata: Record<string, unknown> }[] = [];
        let pageToken: string | undefined;
        do {
          checkExpiry("put");
          const [files, next] = await retrying(signal, () =>
            scoped(signal, () =>
              session.bucket.getFiles({
                prefix: partsPrefix(hash, id),
                autoPaginate: false,
                pageToken,
              }),
            ),
          );
          found.push(...files);
          pageToken = (next as { pageToken?: string } | null | undefined)?.pageToken;
        } while (pageToken !== undefined);
        return found;
      }
      async function removeParts(hash: string, id: string, signal: AbortSignal | undefined) {
        for (const { name } of await partFiles(hash, id, signal)) {
          await retrying(signal, () =>
            scoped(signal, () => session.bucket.file(name).delete({ ignoreNotFound: true })),
          );
        }
      }
      async function composeParts(
        hash: string,
        id: string,
        count: number,
        signal: AbortSignal | undefined,
      ) {
        checkExpiry("put");
        const bucket = session.bucket;
        const target = prefix + hash;
        await scoped(signal, () =>
          bucket.storage.storageTransport.makeRequest({
            method: "POST",
            url: `/storage/v1/b/${bucket.name}/o/${encodeURIComponent(target)}/compose`,
            body: JSON.stringify({
              destination: {
                contentType: "application/octet-stream",
                ...(cacheControl ? { cacheControl } : {}),
              },
              sourceObjects: Array.from({ length: count }, (_, i) => ({
                name: `${partsPrefix(hash, id)}${String(i + 1).padStart(PART_DIGITS, "0")}`,
              })),
            }),
            headers: { "Content-Type": "application/json" },
            queryParameters: { ifGenerationMatch: 0 },
          }),
        );
      }
      const partUpload: PartUpload = {
        minPartBytes: 1,
        maxPartBytes: 5 * 1024 ** 3,
        maxParts: 32,
        removesParts: true,
        async begin(_hash, _size, options) {
          options?.signal?.throwIfAborted();
          const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
          return Array.from({ length: 16 }, () => alphabet[randomInt(alphabet.length)]).join("");
        },
        async listParts(hash, id, { signal } = {}) {
          try {
            return (await renewing(() => partFiles(hash, id, signal))).map(
              ({ name, metadata }): StoredPart => ({
                number: Number(name.slice(name.lastIndexOf("/") + 1)),
                size: Number(metadata.size),
                ...(typeof metadata.md5Hash === "string"
                  ? { md5: Buffer.from(metadata.md5Hash, "base64").toString("hex") }
                  : {}),
              }),
            );
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("put", error);
          }
        },
        async sendPart(hash, id, part, { signal } = {}) {
          const name = `${partsPrefix(hash, id)}${String(part.number).padStart(PART_DIGITS, "0")}`;
          try {
            await renewing(async () => {
              checkExpiry("put");
              await retrying(signal, () =>
                scoped(signal, () =>
                  session.bucket.file(name).save(Buffer.from(part.bytes), {
                    resumable: false,
                    validation: "md5",
                    metadata: { contentType: "application/octet-stream" },
                  }),
                ),
              );
            });
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("put", error);
          }
        },
        async complete(hash, id, all, { signal, refresh } = {}) {
          let held: "held" | undefined;
          try {
            await renewing(async () => {
              try {
                await retrying(signal, () => composeParts(hash, id, all.length, signal));
              } catch (error) {
                const { status, reason } = gsFailure(error);
                if (status !== 412 || reason !== "conditionNotMet") throw error;
                held = "held";
                if (refresh && !(await refreshHeld(hash, signal))) {
                  held = undefined;
                  await composeParts(hash, id, all.length, signal);
                }
              }
            });
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("put", error);
          }
          await removeParts(hash, id, AbortSignal.timeout(ABORT_SETTLE_MS)).catch(() => {});
          return held;
        },
        async abandon(hash, id, { signal } = {}) {
          try {
            await renewing(() => removeParts(hash, id, signal));
            return true;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("put", error);
          }
        },
      };
      function shareFailure(error: unknown, signError: unknown) {
        const raw = signError ?? error;
        if (/client_email|cannot sign/i.test(String((raw as Error)?.message))) {
          return new StoreError(
            "unsupported",
            `share on ${store} as ${identity} needs a credential that can sign: a service account key, or an identity that names a service account allowed to call signBlob`,
            { details: { store, operation: "share", identity } },
          );
        }
        return fail("share", raw);
      }
      function recordFile(key: string, operation: StoreOperation) {
        checkExpiry(operation);
        return session.bucket.file(metadataRoot + key);
      }
      const records: RecordStore = {
        maxKeyLength: 1024 - Buffer.byteLength(metadataRoot),
        async put(key, bytes, { signal } = {}) {
          try {
            await retrying(signal, () =>
              scoped(signal, () =>
                recordFile(key, "put").save(Buffer.from(bytes), {
                  resumable: false,
                  validation: false,
                  contentType: "application/octet-stream",
                }),
              ),
            );
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("put", error);
          }
        },
        async get(key, { signal } = {}) {
          try {
            const [data] = await retrying(signal, () =>
              scoped(signal, () =>
                recordFile(key, "get").download({ decompress: false, validation: false }),
              ),
            );
            return new Uint8Array(data);
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (gsFailure(error).status === 404) return undefined;
            throw fail("get", error);
          }
        },
        async list(listPrefix, { signal, cursor, after, limit } = {}) {
          const base = metadataRoot;
          try {
            checkExpiry("list");
            const [found, next] = await retrying(signal, () =>
              scoped(signal, () =>
                session.bucket.getFiles({
                  prefix: base + listPrefix,
                  autoPaginate: false,
                  maxResults: Math.max(1, Math.min(limit ?? 1000, 1000)),
                  ...(cursor === undefined
                    ? after === undefined
                      ? {}
                      : { startOffset: base + after }
                    : { pageToken: cursor }),
                }),
              ),
            );
            const keys = found
              .map((item) => item.name.slice(base.length))
              .filter((key) => cursor !== undefined || after === undefined || key > after);
            const token = (next as { pageToken?: string } | null | undefined)?.pageToken;
            return token === undefined ? { keys } : { keys, cursor: token };
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("list", error);
          }
        },
        async remove(key, { signal } = {}) {
          try {
            await retrying(signal, () => scoped(signal, () => recordFile(key, "remove").delete()));
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (gsFailure(error).status === 404) return;
            throw fail("remove", error);
          }
        },
      };
      const keptAreas = [prefix, metadataRoot];
      const originals: OriginalStore = {
        async list(listPrefix, { signal, cursor } = {}) {
          try {
            checkExpiry("list");
            const [found, next] = await retrying(signal, () =>
              scoped(signal, () =>
                session.bucket.getFiles({
                  prefix: listPrefix,
                  autoPaginate: false,
                  maxResults: 1000,
                  ...(cursor === undefined ? {} : { pageToken: cursor }),
                }),
              ),
            );
            const items: Original[] = [];
            for (const { name, metadata } of found) {
              const size = Number(metadata.size);
              if (keptAreas.some((area) => name.startsWith(area))) continue;
              if (size === 0 && name.endsWith("/")) continue;
              items.push({ key: name, size, identity: originalIdentity(metadata, "list") });
            }
            const token = (next as { pageToken?: string } | null | undefined)?.pageToken;
            return token === undefined ? { items } : { items, cursor: token };
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("list", error);
          }
        },
        async read(key, { signal } = {}) {
          try {
            checkExpiry("get");
            const [metadata] = await retrying(signal, () =>
              scoped(signal, () => session.bucket.file(key).getMetadata()),
            );
            const identity = originalIdentity(metadata, "get");
            const { body } = await retrying(signal, () =>
              open(key, {}, signal, session.bucket.file(key, { generation: identity.generation })),
            );
            const custom = metadata.metadata as Record<string, string> | undefined;
            return {
              stream: body,
              identity,
              size: Number(metadata.size),
              ...(metadata.contentType ? { contentType: String(metadata.contentType) } : {}),
              ...(custom && Object.keys(custom).length > 0 ? { metadata: custom } : {}),
            };
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("get", error);
          }
        },
        async copy(key, identity, hash, { signal } = {}) {
          try {
            checkExpiry("put");
            const source = session.bucket.file(key, { generation: identity.generation });
            await retrying(signal, () =>
              scoped(signal, () =>
                source.copy(file(hash, "put"), {
                  contentType: "application/octet-stream",
                  ...(cacheControl ? { cacheControl } : {}),
                }),
              ),
            );
            // The SDK sends no ifSourceGenerationMatch, and a versioned bucket keeps the pinned generation after a
            // newer write: the live generation is checked after the copy. A blob left by a "changed" copy holds the
            // bytes of its hash and no entry, so a sweep reports it unused.
            const [live] = await retrying(signal, () =>
              scoped(signal, () => session.bucket.file(key).getMetadata()),
            );
            if (String(live.generation) !== identity.generation) return "changed";
            return "copied";
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const { status } = gsFailure(error);
            if (status === 404 || status === 412) return "changed";
            throw fail("put", error);
          }
        },
      };
      function originalIdentity(
        metadata: { updated?: unknown; generation?: unknown; etag?: unknown },
        operation: StoreOperation,
      ): WriteIdentity {
        const identity = writeIdentity(metadata, operation);
        return typeof metadata.etag === "string" ? { ...identity, etag: metadata.etag } : identity;
      }
      return {
        records,
        originals,
        resumesList: true,
        shareMaxExpiresInS: answer.kind === "serviceAccount" ? 604800 : 43200,
        shareResponseHeaders: true,
        async share(hash, { expiresInS, signal, contentType, contentDisposition }) {
          const target = file(hash, "share");
          let found: boolean;
          try {
            [found] = await retrying(signal, () => scoped(signal, () => target.exists()));
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("share", error);
          }
          if (!found) {
            throw new StoreError("not_found", `The blob ${hash} is not in ${store}`, {
              details: { store, operation: "share", identity, hash },
            });
          }
          const now = Date.now();
          let granted = expiresInS;
          let limited = false;
          if (expiresAt) {
            const remaining = Math.floor((expiresAt.getTime() - now) / 1000);
            if (remaining < 1) {
              throw new StoreError(
                "expired",
                `The credential for ${store} as ${identity} has expired`,
                {
                  details: { store, operation: "share", identity },
                },
              );
            }
            if (remaining < expiresInS) {
              granted = remaining;
              limited = true;
            }
          }
          // The SDK derives X-Goog-Expires from whole seconds, so start on a whole second.
          const start = Math.floor(now / 1000) * 1000;
          const end = start + granted * 1000;
          let url: string;
          const slot: { error?: unknown } = {};
          try {
            [url] = await scoped(signal, () =>
              signing.run(slot, () =>
                target.getSignedUrl({
                  version: "v4",
                  action: "read",
                  expires: end,
                  accessibleAt: new Date(start),
                  ...(signingEndpoint ? { signingEndpoint } : {}),
                  ...(contentType === undefined ? {} : { responseType: contentType }),
                  ...(contentDisposition === undefined
                    ? {}
                    : { responseDisposition: contentDisposition }),
                }),
              ),
            );
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw shareFailure(error, slot.error);
          }
          return {
            url,
            expiresAt: new Date(end),
            expiresInS: granted,
            ...(limited ? { limitedBy: "credential" as const } : {}),
          };
        },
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
            const [exists] = await retrying(signal, () =>
              scoped(signal, () => file(hash, "has").exists()),
            );
            return exists;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("has", error);
          }
        },
        async stat(hash, { signal } = {}) {
          try {
            const [metadata] = await retrying(signal, () =>
              scoped(signal, () => file(hash, "has").getMetadata()),
            );
            const modifiedAt = Date.parse(String(metadata.updated));
            return {
              size: Number(metadata.size),
              modifiedAt: Number.isNaN(modifiedAt) ? undefined : modifiedAt,
            };
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            throw fail("has", error);
          }
        },
        async get(hash, { signal } = {}) {
          return collect(await getStream(hash, { signal }));
        },
        getStream,
        getRange,
        putStream: upload,
        parts: partUpload,
        put: session.client ? put : undefined,
        async *list({ signal, after } = {}) {
          for await (const { hash } of objects(signal, after)) yield hash;
        },
        async *listEntries({ signal, after } = {}) {
          for await (const { hash, metadata } of objects(signal, after)) {
            yield {
              hash,
              identity: writeIdentity(metadata, "list"),
              size: Number(metadata.size),
            };
          }
        },
        async remove(hash, { signal } = {}) {
          try {
            await scoped(signal, () => file(hash, "remove").delete());
            return true;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (gsFailure(error).status === 404) return false;
            throw fail("remove", error);
          }
        },
        [REFRESH_HELD]: (hash, _size, signal) => refreshHeld(hash, signal),
        async writeIdentity(hash, { signal } = {}) {
          try {
            const [metadata] = await scoped(signal, () => file(hash, "has").getMetadata());
            return writeIdentity(metadata, "has");
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            if (gsFailure(error).status === 404) return undefined;
            throw fail("has", error);
          }
        },
        async removeIf(hash, condition, { signal } = {}) {
          try {
            const target = file(hash, "remove");
            const [metadata] = await scoped(signal, () => target.getMetadata());
            const identity = writeIdentity(metadata, "remove");
            const reason = checkRemoveCondition(identity, condition);
            if (reason) return { status: "kept", reason };
            await scoped(signal, () => target.delete({ ifGenerationMatch: identity.generation }));
            return { status: "removed" };
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const { status } = gsFailure(error);
            if (status === 404) return { status: "kept", reason: "missing" };
            if (status === 412) return { status: "kept", reason: "changed" };
            throw fail("remove", error);
          }
        },
      };
    },
  };
}

export const gsAdapter = createGsAdapter();
