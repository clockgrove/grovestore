import { storeAddress } from "./blob-store-address.ts";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import type { IHttpClient } from "@azure/storage-blob";
import { credentialExpiry } from "./blob-store-cloud.ts";
import { isFolderMarker, REFRESH_HELD } from "./blob-store-core.ts";
import type {
  ByteRange,
  CallOptions,
  PartUpload,
  RangeRead,
  RemoveResult,
  StoreAdapter,
  StoreErrorKind,
  StreamSource,
} from "./blob-store.ts";
import {
  ABORT_SETTLE_MS,
  checkRemoveCondition,
  collect,
  DEFAULT_IDLE_TIMEOUT_MS,
  drain,
  StoreError,
} from "./blob-store.ts";

import { isMissingModule, SDK_PACKAGES, type SdkPackage, installCommand } from "./sdk.ts";

const BLOCK_BYTES = 4 * 1024 * 1024;
const SHARE_MAX_EXPIRES_IN_S = 604800;

/** The permissions a SAS token grants, when it says. */
// Azure can include the starting name or ignore startFrom entirely.
function pastStart(name: string, after: string | undefined): boolean {
  return after === undefined || name > after;
}

function sasToken(token: string | undefined) {
  return new URLSearchParams(token).get("sp") ?? undefined;
}

/**
 * Rejects a failed import of `peer` with how to install it. Each import has its own `.catch`, which tells bundlers that
 * the package is optional.
 */
function missing(peer: SdkPackage) {
  return (cause: unknown): never => {
    if (!isMissingModule(cause)) throw cause;
    const { name, version } = peer;
    const install = installCommand([peer]);
    throw new StoreError("unsupported", `The az store needs ${name}@${version}. Run ${install}`, {
      details: { packages: [{ name, version }], install },
      cause,
    });
  };
}

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function checkEndpoint(endpoint: string) {
  const bad = (message: string) => new StoreError("invalid_input", message);
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw bad("The endpoint option is an https URL, or an http URL for a loopback host");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw bad("The endpoint option is an https URL, or an http URL for a loopback host");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    endpoint.includes("?") ||
    endpoint.includes("#")
  ) {
    throw bad("The endpoint option takes no username, password, query or fragment");
  }
  const host = url.hostname;
  const loopback = host === "localhost" || host === "[::1]" || LOOPBACK_V4.test(host);
  if (url.protocol === "http:" && !loopback) {
    throw bad("Plain http is allowed for an endpoint only when its host is a loopback host");
  }
}

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

function parseUri(uri: URL) {
  let address: ReturnType<typeof storeAddress>;
  try {
    address = storeAddress(uri);
  } catch {
    throw new StoreError("invalid_input", "Invalid az prefix encoding");
  }
  const { account, bucket: container, blobRoot, metadataRoot } = address;
  if (
    !account ||
    !/^[a-z0-9]{3,24}$/.test(account) ||
    !container ||
    !/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(container) ||
    container.includes("--") ||
    uri.port ||
    uri.username ||
    uri.password ||
    uri.hash
  ) {
    throw new StoreError("invalid_input", "Expected az://account/container[/prefix]");
  }
  for (const key of uri.searchParams.keys()) {
    if (key !== "endpoint" && key !== "cacheControl") {
      throw new StoreError(
        "invalid_input",
        `An az store URI takes the options endpoint and cacheControl, not ${key}: az://account/container[/prefix]?endpoint=<url>&cacheControl=immutable`,
      );
    }
  }
  const cacheControlOption = uri.searchParams.get("cacheControl");
  if (cacheControlOption !== null && cacheControlOption !== "immutable") {
    throw new StoreError("invalid_input", "The cacheControl option accepts only immutable");
  }
  const cacheControl = cacheControlOption === null ? undefined : IMMUTABLE_CACHE_CONTROL;
  const endpoint = uri.searchParams.get("endpoint") ?? undefined;
  if (endpoint !== undefined) checkEndpoint(endpoint);
  return { account, container, endpoint, cacheControl, blobRoot, metadataRoot };
}

const IDLE_CODE = "IDLE_TIMEOUT";

/** Finds the idle-timeout error a destroyed socket left in `error` or its causes. */
function idleCause(error: unknown): boolean {
  for (let e = error, n = 0; e && typeof e === "object" && n < 5; n++) {
    if ((e as { code?: unknown }).code === IDLE_CODE) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * The account's Blob service URL is the `endpoint` query option of the store URI, else `endpoint`, else
 * https://account.blob.core.windows.net. Only the URI option is checked (https, or http for a loopback host);
 * this argument is trusted, and tests point it at a local server.
 * Without `httpClient` the SDK's own Node client runs on an agent whose sockets are destroyed after `idleTimeoutMs`
 * without a byte in either direction; the SDK's per-try timeout would instead cap a slow but live transfer.
 */
export function createAzAdapter(httpClient?: IHttpClient, endpoint?: string): StoreAdapter {
  return {
    scheme: "az",
    async open(uri, context) {
      const {
        account,
        container,
        blobRoot,
        metadataRoot,
        endpoint: named,
        cacheControl,
      } = parseUri(uri);
      const sdk = await import("@azure/storage-blob").catch(missing(SDK_PACKAGES.az.base[0]));
      const store = uri.href;
      const accepts: ("accountKey" | "sas" | "identity")[] = ["accountKey", "sas", "identity"];
      const answer = await context.credential({
        accepts,
        operations: ["put", "get", "has", "list", "remove", "share"],
      });
      if (!answer) {
        throw new StoreError(
          "unauthenticated",
          `The az store ${store} needs a credential; accepted kinds: ${accepts.join(", ")}`,
          {
            details: { store, operation: "open", identity: "anonymous", accepts },
          },
        );
      }
      const invalid = () =>
        new StoreError(
          "credential_failed",
          "An az store accepts accountKey or sas with a token, or identity",
          {
            details: {
              store,
              operation: "open",
              identity: answer.identity ?? "anonymous",
              accepts,
            },
          },
        );
      const url = new URL(
        `${(named ?? endpoint ?? `https://${account}.blob.core.windows.net`).replace(/\/+$/, "")}/${container}`,
      );
      const idleTimeoutMs = context.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      const agent =
        url.protocol === "http:"
          ? new http.Agent({ keepAlive: true })
          : new https.Agent({ keepAlive: true });
      const idled = new WeakSet<Socket>();
      const connect = (agent as unknown as { createConnection: (...a: unknown[]) => Socket })
        .createConnection;
      (agent as unknown as { createConnection: (...a: unknown[]) => Socket }).createConnection = (
        ...args
      ) => {
        const socket = connect.apply(agent, args);
        socket.setTimeout(idleTimeoutMs);
        // A destroyed pooled socket has no request to report to; an active one reports through its request.
        socket.on("error", () => {});
        socket.once("timeout", () => {
          idled.add(socket);
          socket.destroy(
            Object.assign(new Error("no bytes moved within the idle limit"), { code: IDLE_CODE }),
          );
        });
        return socket;
      };
      const idleFactory = {
        create: (next: { sendRequest(r: never): unknown }) => ({
          sendRequest(request: { agent?: unknown }) {
            request.agent ??= agent;
            return Promise.resolve(next.sendRequest(request as never)).then((response) => {
              const message = (response as { readableStreamBody?: unknown } | undefined)
                ?.readableStreamBody as (Readable & { socket?: Socket | null }) | undefined;
              // Time passes unmeasured while the consumer holds the body paused; only a body being read can go idle.
              if (message && typeof message.pause === "function") {
                const arm = (ms: number) => message.socket?.setTimeout(ms);
                message.on("pause", () => arm(0));
                message.on("resume", () => arm(idleTimeoutMs));
              }
              return response;
            });
          },
        }),
      };
      const services = new WeakMap<object, InstanceType<typeof sdk.BlobServiceClient>>();
      const pipelineFor = (credential: Parameters<typeof sdk.newPipeline>[0]) => {
        const pipeline = sdk.newPipeline(credential, { httpClient });
        pipeline.factories.push(idleFactory as never);
        const container = new sdk.ContainerClient(url.href, pipeline);
        services.set(
          container,
          new sdk.BlobServiceClient(
            `${url.origin}${url.pathname.replace(/\/[^/]*$/, "")}`,
            pipeline,
          ),
        );
        return container;
      };
      const federated = answer.kind === "identity";
      const identity =
        answer.identity ??
        (federated ? "DefaultAzureCredential" : answer.kind === "accountKey" ? account : "sas");
      const fail = (
        kind: StoreErrorKind,
        operation: string,
        status?: number,
        code?: string,
        timeoutMs?: number,
      ) => {
        const hint =
          federated && kind === "expired"
            ? ". Restore the Azure platform identity or sign in again with az login"
            : "";
        return new StoreError(kind, `${kind} (${operation} on ${store} as ${identity})${hint}`, {
          details: { store, operation, identity, status, code, timeoutMs },
        });
      };
      let expiry = credentialExpiry("expiresAt" in answer ? answer.expiresAt : undefined, {
        store,
        operation: "open",
        identity,
      });
      const checkExpiry = (operation: string) => {
        if (!federated && expiry !== undefined && expiry <= Date.now())
          throw fail("expired", operation);
      };
      async function identityClient(operation: string) {
        const { DefaultAzureCredential } = await import("@azure/identity").catch(
          missing(SDK_PACKAGES.az.identity),
        );
        try {
          const provider = new DefaultAzureCredential();
          let first: Awaited<ReturnType<typeof provider.getToken>> | undefined =
            await provider.getToken(sdk.StorageOAuthScopes);
          expiry = first.expiresOnTimestamp;
          if (expiry <= Date.now()) throw fail("expired", operation);
          const credential: Pick<typeof provider, "getToken"> = {
            async getToken(scopes, options) {
              try {
                // Seed the SDK pipeline with the token resolved for describe, then honor its refresh requests.
                const token =
                  first && first.expiresOnTimestamp > Date.now() && !options?.claims
                    ? first
                    : await provider.getToken(scopes, options);
                first = undefined;
                expiry = token.expiresOnTimestamp;
                if (expiry <= Date.now()) throw fail("expired", "credentials");
                return token;
              } catch {
                throw fail("expired", "credentials");
              }
            },
          };
          return pipelineFor(credential);
        } catch (error) {
          if (error instanceof StoreError) throw error;
          throw fail(operation === "open" ? "credential_failed" : "expired", operation);
        }
      }
      let client: InstanceType<typeof sdk.ContainerClient>;
      if (federated) {
        client = await identityClient("open");
      } else if (answer.kind === "accountKey" && answer.accountKey) {
        client = pipelineFor(new sdk.StorageSharedKeyCredential(account, answer.accountKey));
      } else if (answer.kind === "sas" && answer.token) {
        url.search = answer.token;
        if (!url.searchParams.get("sig")) throw invalid();
        const se = url.searchParams.get("se");
        if (se !== null) expiry = Math.min(expiry ?? Infinity, Date.parse(se));
        client = pipelineFor(new sdk.AnonymousCredential());
      } else {
        throw invalid();
      }
      // The SDK or SAS token can supply an expiry independently of expiresAt.
      if (expiry !== undefined && !Number.isFinite(expiry)) throw invalid();
      checkExpiry("open");
      const blob = (hash: string) => client.getBlockBlobClient(blobRoot + hash);
      const recordBlob = (key: string) => client.getBlockBlobClient(`${metadataRoot}${key}`);
      function mapError(operation: string, signal: AbortSignal | undefined, error: unknown): never {
        if (signal?.aborted) throw signal.reason;
        if (idleCause(error))
          throw fail("unavailable", operation, undefined, undefined, idleTimeoutMs);
        if (error instanceof StoreError) {
          if (federated && error.kind === "expired") throw fail("expired", operation);
          throw error;
        }
        if (!sdk.isRestError(error)) throw fail("unavailable", operation);
        const { statusCode: status, code, details } = error;
        const detail =
          details && typeof details === "object" && "authenticationErrorDetail" in details
            ? details.authenticationErrorDetail
            : undefined;
        checkExpiry(operation);
        if (
          code === "ExpiredAuthenticationToken" ||
          ((code === "InvalidAuthenticationInfo" || code === "AuthenticationFailed") &&
            typeof detail === "string" &&
            /expired|expiry .*current/i.test(detail)) ||
          (code === "AuthenticationFailed" && /expired|expiry .*current/i.test(error.message))
        )
          throw fail("expired", operation, status, code);
        if (status === 404) throw fail("not_found", operation, status, code);
        if (status === 401 || code === "AuthenticationFailed")
          throw fail("unauthenticated", operation, status, code);
        if (status === 403) throw fail("forbidden", operation, status, code);
        throw fail("unavailable", operation, status, code);
      }
      async function run<T>(
        operation: string,
        signal: AbortSignal | undefined,
        call: () => Promise<T>,
      ): Promise<T> {
        signal?.throwIfAborted();
        checkExpiry(operation);
        try {
          return await call();
        } catch (error) {
          return mapError(operation, signal, error);
        }
      }
      /** List Blobs reports ETags bare and HEAD quoted; the quoted form is the one a condition sends. */
      const quoted = (etag: string | undefined) =>
        etag === undefined || etag === "" ? undefined : /^(W\/)?"/.test(etag) ? etag : `"${etag}"`;
      const writeIdentity = (
        properties: { lastModified?: Date; etag?: string },
        operation: string,
      ) => {
        const modifiedAt = properties.lastModified?.getTime();
        const etag = quoted(properties.etag);
        if (modifiedAt === undefined || !Number.isFinite(modifiedAt) || !etag)
          throw fail("unavailable", operation);
        return { modifiedAt, etag };
      };
      async function* blobs(signal: AbortSignal | undefined, after?: string) {
        const names = blobRoot;
        signal?.throwIfAborted();
        const pages = client
          .listBlobsFlat({
            prefix: names,
            ...(after === undefined ? {} : { startFrom: `${names}${after}` }),
          })
          .byPage({ maxPageSize: 5000 });
        const pager = pages[Symbol.asyncIterator]();
        try {
          for (;;) {
            signal?.throwIfAborted();
            checkExpiry("list");
            let next: Awaited<ReturnType<typeof pager.next>>;
            try {
              next = await pager.next();
            } catch (error) {
              return mapError("list", signal, error);
            }
            if (next.done) return;
            for (const item of next.value.segment.blobItems) {
              const hash = item.name.slice(names.length);
              if (!pastStart(hash, after)) continue;
              if (item.name.startsWith(names) && /^[0-9a-f]{64}$/.test(hash)) yield { hash, item };
            }
          }
        } finally {
          await pager.return?.();
        }
      }
      /** Hands a download's body on as a web stream that fails with the abort's reason or an idle-timeout error. */
      const webBody = (readableStreamBody: unknown, signal: AbortSignal | undefined) => {
        const body = readableStreamBody as Readable;
        // The SDK's retriable wrapper reports a destroyed socket as a bare AbortError, so ask the socket.
        const socket = (body as unknown as { source?: { socket?: Socket | null } }).source?.socket;
        const abort = () => body.destroy(signal?.reason);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
        body.once("close", () => signal?.removeEventListener("abort", abort));
        const mapped = new Readable({
          read: () => body.resume(),
          destroy: (error, done) => {
            body.destroy();
            done(error);
          },
        });
        body.on("data", (chunk) => {
          if (!mapped.push(chunk)) body.pause();
        });
        body.once("end", () => mapped.push(null));
        body.once("error", (error) => {
          mapped.destroy(
            signal?.aborted
              ? signal.reason
              : idleCause(error) || (socket && idled.has(socket))
                ? fail("unavailable", "get", undefined, undefined, idleTimeoutMs)
                : error,
          );
        });
        return Readable.toWeb(mapped, {
          strategy: { highWaterMark: 1 },
        }) as ReadableStream<Uint8Array>;
      };
      const getStream = (hash: string, { signal }: CallOptions = {}) =>
        run("get", signal, async () => {
          const { readableStreamBody } = await blob(hash).download(0, undefined, {
            abortSignal: signal,
          });
          if (!readableStreamBody) throw fail("unavailable", "get");
          return webBody(readableStreamBody, signal);
        });
      const getRange = async (
        hash: string,
        { offset, length }: ByteRange,
        { signal }: CallOptions = {},
      ): Promise<RangeRead> => {
        const read = await run("get", signal, async () => {
          let download: Awaited<ReturnType<ReturnType<typeof blob>["download"]>>;
          try {
            download = await blob(hash).download(offset, length, { abortSignal: signal });
          } catch (error) {
            if (sdk.isRestError(error) && error.statusCode === 416) return undefined;
            throw error;
          }
          if (!download.readableStreamBody) throw fail("unavailable", "get");
          const first = /^bytes (\d+)-/.exec(download.contentRange ?? "")?.[1];
          return {
            stream: webBody(download.readableStreamBody, signal),
            start: first === undefined ? 0 : Number(first),
          };
        });
        return read ?? { stream: new Blob([]).stream(), start: offset };
      };
      /** Whether the container holds a blob of this size; false when it cannot tell. */
      const holds = async (hash: string, size: number, abortSignal?: AbortSignal) => {
        try {
          return (await blob(hash).getProperties({ abortSignal })).contentLength === size;
        } catch {
          return false;
        }
      };
      /** Makes a held blob's Last-Modified and ETag current without touching its content; false when the blob is gone. */
      const touch = async (hash: string, abortSignal?: AbortSignal) => {
        try {
          const properties = await blob(hash).getProperties({ abortSignal });
          await blob(hash).setMetadata(properties.metadata ?? {}, { abortSignal });
          return true;
        } catch (error) {
          if (sdk.isRestError(error) && (error.statusCode === 404 || error.code === "BlobNotFound"))
            return false;
          throw error;
        }
      };
      const putStream = (
        hash: string,
        source: StreamSource,
        { size, signal, refresh }: { size: number; signal?: AbortSignal; refresh?: boolean },
      ) =>
        run("put", signal, async () => {
          // Returns whether the name was already held.
          const upload = async (check: boolean) => {
            // Above one block, ask first: a held name is refused only after every block was sent.
            if (check && size > BLOCK_BYTES && (await holds(hash, size, signal))) {
              await drain(source());
              return true;
            }
            const body = Readable.fromWeb(source() as NodeWebStream<Uint8Array>);
            try {
              // The SDK stages private blocks and commits the block list only after clean EOF.
              await blob(hash).uploadStream(body, BLOCK_BYTES, 2, {
                abortSignal: signal,
                conditions: { ifNoneMatch: "*" },
                ...(cacheControl && { blobHTTPHeaders: { blobCacheControl: cacheControl } }),
              });
              return false;
            } catch (error) {
              // The commit may have landed before the abort took effect: a blob of this size under the name is success.
              if (
                signal?.aborted &&
                (await holds(hash, size, AbortSignal.timeout(ABORT_SETTLE_MS)))
              )
                return false;
              if (
                sdk.isRestError(error) &&
                ((error.statusCode === 412 && error.code === "ConditionNotMet") ||
                  (error.statusCode === 409 && error.code === "BlobAlreadyExists"))
              )
                return true;
              throw error;
            } finally {
              body.destroy();
            }
          };
          if (!(await upload(true))) return;
          if (!refresh) return "held";
          // A sweep may delete the blob between the check and the refresh: write it once more.
          if (!(await touch(hash, signal))) {
            await upload(false);
            return;
          }
          return "held";
        });
      const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";
      // 48 bytes, the length of the SDK's own block ids: Azure refuses a block whose id length differs from those already on the blob.
      const blockId = (id: string, number: number, sha256: string) =>
        Buffer.concat([
          Buffer.from(id, "ascii"),
          Buffer.from(String(number).padStart(8, "0"), "ascii"),
          Buffer.from(sha256, "hex"),
        ]).toString("base64");
      async function renewing<T>(
        signal: AbortSignal | undefined,
        attempt: () => Promise<T>,
      ): Promise<T> {
        try {
          return await attempt();
        } catch (error) {
          signal?.throwIfAborted();
          if (!federated || !(error instanceof StoreError) || error.kind !== "expired") throw error;
          // Replace the pipeline too: its cached bearer token was rejected before local expiry.
          client = await identityClient("put");
          signal?.throwIfAborted();
          return attempt();
        }
      }
      const runPart = <T>(signal: AbortSignal | undefined, call: () => Promise<T>) =>
        renewing(signal, () => run("put", signal, call));

      const parts: PartUpload = {
        minPartBytes: 1,
        maxPartBytes: 4000 * 1024 * 1024,
        maxParts: 50000,
        removesParts: false,
        async begin(_hash, _size, options) {
          options?.signal?.throwIfAborted();
          return Array.from(randomBytes(8), (b) => ID_CHARS[b % ID_CHARS.length]).join("");
        },
        listParts: (hash, id, { signal } = {}) =>
          runPart(signal, async () => {
            let listed: Awaited<ReturnType<ReturnType<typeof blob>["getBlockList"]>>;
            try {
              listed = await blob(hash).getBlockList("uncommitted", { abortSignal: signal });
            } catch (error) {
              if (sdk.isRestError(error) && error.statusCode === 404) return [];
              throw error;
            }
            const found = [];
            for (const { name, size } of listed.uncommittedBlocks ?? []) {
              const raw = Buffer.from(name, "base64");
              if (raw.length !== 48 || raw.toString("ascii", 0, 8) !== id) continue;
              const number = Number(raw.toString("ascii", 8, 16));
              if (!Number.isSafeInteger(number) || number < 1) continue;
              found.push({ number, size, sha256: raw.subarray(16).toString("hex") });
            }
            return found;
          }),
        sendPart: (hash, id, part, { signal } = {}) =>
          runPart(signal, async () => {
            // Put Block may reject an empty block; complete commits an empty list for an empty file.
            if (part.bytes.byteLength === 0) return;
            await blob(hash).stageBlock(
              blockId(id, part.number, part.sha256),
              part.bytes as Uint8Array<ArrayBuffer>,
              part.bytes.byteLength,
              { abortSignal: signal, transactionalContentMD5: Buffer.from(part.md5, "hex") },
            );
          }),
        complete: (hash, id, all, { signal, refresh } = {}) =>
          runPart(signal, async () => {
            const ids = [...all]
              .filter((part) => part.size > 0)
              .sort((a, b) => a.number - b.number)
              .map((part) => blockId(id, part.number, part.sha256 as string));
            const commit = async () => {
              try {
                await blob(hash).commitBlockList(ids, {
                  abortSignal: signal,
                  conditions: { ifNoneMatch: "*" },
                  ...(cacheControl && { blobHTTPHeaders: { blobCacheControl: cacheControl } }),
                });
                return false;
              } catch (error) {
                if (
                  sdk.isRestError(error) &&
                  (error.statusCode === 412 || error.statusCode === 409) &&
                  (error.code === "ConditionNotMet" || error.code === "BlobAlreadyExists")
                )
                  return true;
                throw error;
              }
            };
            if (!(await commit())) return;
            if (!refresh) return "held";
            if (!(await touch(hash, signal))) {
              if (!(await commit())) return;
            }
            return "held";
          }),
        async abandon() {
          return false;
        },
      };
      const sasPermissions = answer.kind === "sas" ? sasToken(answer.token) : undefined;
      const credentialSaid = (allowed: boolean) => ({
        state: allowed ? ("allowed" as const) : ("denied" as const),
        learnedBy: "credential" as const,
      });
      return {
        shareMaxExpiresInS: SHARE_MAX_EXPIRES_IN_S,
        resumesList: true,
        shareResponseHeaders: true,
        parts,
        async describe() {
          return {
            identity,
            auth: answer.kind,
            expiresAt: expiry === undefined ? undefined : new Date(expiry),
            operations:
              answer.kind === "accountKey"
                ? { share: credentialSaid(true) }
                : answer.kind === "sas"
                  ? {
                      share: credentialSaid(false),
                      ...(sasPermissions === undefined
                        ? {}
                        : {
                            list: credentialSaid(sasPermissions.includes("l")),
                            remove: credentialSaid(sasPermissions.includes("d")),
                          }),
                    }
                  : {},
          };
        },
        async share(hash, { expiresInS, contentType, contentDisposition, signal }) {
          if (answer.kind === "sas") {
            throw new StoreError(
              "forbidden",
              `A SAS token cannot sign a share link; share needs an accountKey or identity credential (share on ${store} as ${identity})`,
              {
                details: {
                  store,
                  operation: "share",
                  identity,
                  accepts: ["accountKey", "identity"],
                },
              },
            );
          }
          if (!(await run("share", signal, () => blob(hash).exists({ abortSignal: signal })))) {
            throw new StoreError("not_found", `The blob ${hash} is not in ${store}`, {
              details: { store, operation: "share", identity, hash },
            });
          }
          // The SAS carries its expiry in whole seconds; start from one so expiresAt matches the link.
          const now = Math.floor(Date.now() / 1000) * 1000;
          let granted = expiresInS;
          let limited = false;
          if (!federated && expiry !== undefined) {
            const remaining = Math.floor((expiry - now) / 1000);
            if (remaining < 1) throw fail("expired", "share");
            if (remaining < expiresInS) {
              granted = remaining;
              limited = true;
            }
          }
          const expiresOn = new Date(now + granted * 1000);
          const values = {
            containerName: container,
            blobName: blobRoot + hash,
            permissions: sdk.BlobSASPermissions.parse("r"),
            expiresOn,
            ...(contentType === undefined ? {} : { contentType }),
            ...(contentDisposition === undefined ? {} : { contentDisposition }),
          };
          let sas: { toString(): string };
          if (federated) {
            const service = services.get(client);
            if (!service) throw fail("unavailable", "share");
            const key = await run("share", signal, () =>
              service.getUserDelegationKey(new Date(now), expiresOn, { abortSignal: signal }),
            );
            sas = sdk.generateBlobSASQueryParameters(values, key, account);
          } else {
            sas = sdk.generateBlobSASQueryParameters(
              values,
              new sdk.StorageSharedKeyCredential(account, answer.accountKey ?? ""),
            );
          }
          return {
            url: `${blob(hash).url}?${sas.toString()}`,
            expiresAt: expiresOn,
            expiresInS: granted,
            ...(limited ? { limitedBy: "credential" as const } : {}),
          };
        },
        has: (hash, { signal } = {}) =>
          run("has", signal, () => blob(hash).exists({ abortSignal: signal })),
        stat: (hash, { signal } = {}) =>
          run("stat", signal, async () => {
            const { contentLength, lastModified } = await blob(hash).getProperties({
              abortSignal: signal,
            });
            if (contentLength === undefined) throw new Error("The store reported no size");
            return { size: contentLength, modifiedAt: lastModified?.getTime() };
          }),
        async *list({ signal, after } = {}) {
          for await (const { hash } of blobs(signal, after)) yield hash;
        },
        async *listEntries({ signal, after } = {}) {
          for await (const { hash, item } of blobs(signal, after)) {
            yield {
              hash,
              identity: writeIdentity(
                { lastModified: item.properties.lastModified, etag: item.properties.etag },
                "list",
              ),
              size: item.properties.contentLength,
            };
          }
        },
        remove: (hash, { signal } = {}) =>
          run("remove", signal, async () => {
            const { succeeded } = await blob(hash).deleteIfExists({
              deleteSnapshots: "include",
              abortSignal: signal,
            });
            return succeeded;
          }),
        [REFRESH_HELD]: (hash, _size, signal) => run("put", signal, () => touch(hash, signal)),
        writeIdentity: (hash, { signal } = {}) =>
          run("stat", signal, async () =>
            writeIdentity(await blob(hash).getProperties({ abortSignal: signal }), "stat"),
          ),
        removeIf: (hash, condition, { signal } = {}) =>
          run("remove", signal, async (): Promise<RemoveResult> => {
            let identity: ReturnType<typeof writeIdentity>;
            try {
              identity = writeIdentity(
                await blob(hash).getProperties({ abortSignal: signal }),
                "remove",
              );
            } catch (error) {
              if (sdk.isRestError(error) && error.statusCode === 404)
                return { status: "kept", reason: "missing" };
              throw error;
            }
            const reason = checkRemoveCondition(identity, condition);
            if (reason) return { status: "kept", reason };
            try {
              await blob(hash).delete({
                abortSignal: signal,
                deleteSnapshots: "include",
                conditions: { ifMatch: identity.etag },
              });
            } catch (error) {
              if (sdk.isRestError(error)) {
                if (error.statusCode === 412) return { status: "kept", reason: "changed" };
                if (error.statusCode === 404) return { status: "kept", reason: "missing" };
              }
              throw error;
            }
            return { status: "removed" };
          }),
        records: {
          maxKeyLength: 1024 - new TextEncoder().encode(metadataRoot).byteLength,
          put: (key, bytes, { signal } = {}) =>
            run("put", signal, async () => {
              await recordBlob(key).upload(bytes as Uint8Array<ArrayBuffer>, bytes.byteLength, {
                abortSignal: signal,
              });
            }),
          get: (key, { signal } = {}) =>
            run("get", signal, async () => {
              try {
                const { readableStreamBody } = await recordBlob(key).download(0, undefined, {
                  abortSignal: signal,
                });
                if (!readableStreamBody) throw fail("unavailable", "get");
                return await collect(webBody(readableStreamBody, signal));
              } catch (error) {
                if (sdk.isRestError(error) && error.statusCode === 404) return undefined;
                throw error;
              }
            }),
          list: (keyPrefix, { cursor, after, limit, signal } = {}) =>
            run("list", signal, async () => {
              const from = after === undefined ? undefined : `${metadataRoot}${after}`;
              const pages = client
                .listBlobsFlat({
                  prefix: `${metadataRoot}${keyPrefix}`,
                  ...(cursor === undefined && from !== undefined ? { startFrom: from } : {}),
                })
                .byPage({
                  maxPageSize: Math.max(1, Math.min(limit ?? 1000, 1000)),
                  ...(cursor ? { continuationToken: cursor } : {}),
                });
              const { value } = await pages[Symbol.asyncIterator]().next();
              const keys = (value?.segment.blobItems ?? [])
                .map((item: { name: string }) => item.name)
                .filter((name: string) => pastStart(name, from) && name.startsWith(metadataRoot))
                .map((name: string) => name.slice(metadataRoot.length));
              const next = value?.continuationToken;
              return next ? { keys, cursor: next } : { keys };
            }),
          remove: (key, { signal } = {}) =>
            run("remove", signal, async () => {
              await recordBlob(key).deleteIfExists({
                deleteSnapshots: "include",
                abortSignal: signal,
              });
            }),
        },
        originals: {
          list: (keyPrefix, { cursor, signal } = {}) =>
            run("list", signal, async () => {
              const pages = client
                .listBlobsFlat({ prefix: keyPrefix, includeMetadata: true })
                .byPage({ maxPageSize: 1000, ...(cursor ? { continuationToken: cursor } : {}) });
              const { value } = await pages[Symbol.asyncIterator]().next();
              const items = [];
              for (const item of value?.segment.blobItems ?? []) {
                if (item.name.startsWith(blobRoot) || item.name.startsWith(metadataRoot)) continue;
                if (isFolderMarker(item.name, item.properties.contentLength, item.metadata))
                  continue;
                items.push({
                  key: item.name,
                  size: item.properties.contentLength ?? 0,
                  identity: writeIdentity(item.properties, "list"),
                });
              }
              const next = value?.continuationToken;
              return next ? { items, cursor: next } : { items };
            }),
          read: (key, { signal } = {}) =>
            run("get", signal, async () => {
              const download = await client
                .getBlockBlobClient(key)
                .download(0, undefined, { abortSignal: signal });
              if (!download.readableStreamBody) throw fail("unavailable", "get");
              const metadata = download.metadata;
              return {
                stream: webBody(download.readableStreamBody, signal),
                identity: writeIdentity(download, "get"),
                size: download.contentLength ?? 0,
                ...(download.contentType ? { contentType: download.contentType } : {}),
                ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
              };
            }),
          copy: (key, identity, hash, { signal } = {}) =>
            run("put", signal, async () => {
              const target = blob(hash);
              try {
                const poller = await target.beginCopyFromURL(client.getBlockBlobClient(key).url, {
                  abortSignal: signal,
                  sourceConditions: { ifMatch: identity.etag },
                });
                await poller.pollUntilDone();
                // Copy Blob carries the original's properties over; a put blob has only the store's own.
                await target.setHTTPHeaders(
                  cacheControl ? { blobCacheControl: cacheControl } : {},
                  { abortSignal: signal },
                );
                await target.setMetadata({}, { abortSignal: signal });
                return "copied" as const;
              } catch (error) {
                if (
                  sdk.isRestError(error) &&
                  (error.statusCode === 412 || error.statusCode === 404)
                )
                  return "changed" as const;
                throw error;
              }
            }),
        },
        getStream,
        getRange,
        async get(hash, options) {
          return collect(await getStream(hash, options));
        },
        putStream,
        put: federated
          ? async (hash, bytes, options) => {
              const source = () => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
              const size = {
                size: bytes.byteLength,
                signal: options?.signal,
                refresh: options?.refresh,
              };
              return renewing(options?.signal, () => putStream(hash, source, size));
            }
          : undefined,
      };
    },
  };
}
export const azAdapter = createAzAdapter();
