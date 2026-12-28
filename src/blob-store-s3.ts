import { storeAddress } from "./blob-store-address.ts";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import type {
  AdapterContext,
  Original,
  OriginalStore,
  CredentialAnswer,
  CredentialKind,
  ByteRange,
  RangeRead,
  RecordStore,
  PreparedRemoval,
  RemoveCondition,
  StoreAdapter,
  StoreBackend,
  StoreErrorKind,
  StoreOperation,
  StreamSource,
  UploadLink,
  PartUpload,
  StoredPart,
  Versioning,
} from "./blob-store-core.ts";
import {
  ABORT_SETTLE_MS,
  isFolderMarker,
  type ListingRemovalBackend,
  prepareRemoval,
  checkRemoveCondition,
  collect,
  DEFAULT_IDLE_TIMEOUT_MS,
  drain,
  REFRESH_HELD,
  StoreError,
} from "./blob-store-core.ts";
import { credentialExpiry } from "./blob-store-cloud.ts";
import { continuation } from "./listing-continuation.ts";

import { isMissingModule, SDK_PACKAGES, installCommand } from "./sdk.ts";

const HASH = /^[0-9a-f]{64}$/;
// Where the SDK switches from one request to a multipart upload.
const PART_BYTES = 5 * 1024 * 1024;
// The most CopyObject takes.
const COPY_MAX_BYTES = 5 * 1024 ** 3;
/** The part size of a multipart copy: 5 TiB, the largest object, fits in 5,120 parts. */
const COPY_PART_BYTES = 1024 ** 3;
const COPY_MAX_PARTS = 10000;
const ALLOWED_PARAMS = new Set([
  "endpoint",
  "region",
  "forcePathStyle",
  "conditionalWrites",
  "cacheControl",
]);

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const OPERATIONS: StoreOperation[] = ["put", "get", "has", "list", "remove", "share", "upload"];
// SigV4's longest presigned URL: 7 days.
const LINK_MAX_EXPIRES_IN_S = 604800;

type ClientModule = typeof import("@aws-sdk/client-s3");
type StorageModule = typeof import("@aws-sdk/lib-storage");
type PresignerModule = typeof import("@aws-sdk/s3-request-presigner");
type Client = import("@aws-sdk/client-s3").S3Client;
type KeyAnswer = Extract<CredentialAnswer, { kind: "key" }>;

type Federated = Extract<CredentialAnswer, { kind: "profile" | "identity" }>;

type IniProvider = ReturnType<typeof import("@aws-sdk/credential-provider-ini").fromIni>;
type RefreshOptions = Parameters<IniProvider>[0] & {
  forceRefresh?: boolean;
  rejectedAccessKeyId?: string;
};

/** True when the SDK looked everywhere and found nothing, as opposed to a credential that lapsed. */
function foundNoCredential(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^Could not (load credentials from any providers|resolve credentials using profile)/.test(
      error.message,
    )
  );
}

async function loadProvider(answer: Federated) {
  const named = answer.kind === "profile";
  if (named && !answer.profile?.trim()) {
    throw new StoreError("credential_failed", "An AWS profile needs a name");
  }
  try {
    if (named) {
      // A named profile must not fall through to the instance role when it is missing.
      const { fromIni } = await import("@aws-sdk/credential-provider-ini");
      return (options?: RefreshOptions) =>
        fromIni({ profile: answer.profile, ignoreCache: true })(options);
    }
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    return (options?: RefreshOptions) => defaultProvider({ ignoreCache: true })(options);
  } catch (cause) {
    if (!isMissingModule(cause)) throw cause;
    const { name, version } = SDK_PACKAGES.s3[answer.kind];
    const install = installCommand([{ name, version }]);
    throw new StoreError(
      "unsupported",
      `An s3 ${answer.kind} needs ${name} ${version}; install with: ${install}`,
      {
        details: { packages: [{ name, version }], install },
        cause,
      },
    );
  }
}

interface Sdk {
  s3: ClientModule;
  storage: StorageModule;
  presigner: PresignerModule;
}

async function loadSdk(): Promise<Sdk> {
  try {
    const s3 = await import("@aws-sdk/client-s3");
    const storage = await import("@aws-sdk/lib-storage");
    const presigner = await import("@aws-sdk/s3-request-presigner");
    return { s3, storage, presigner };
  } catch (cause) {
    if (!isMissingModule(cause)) throw cause;
    const packages = SDK_PACKAGES.s3.base;
    const install = installCommand(packages);
    throw new StoreError("unsupported", `An s3 store needs the AWS SDK. Run ${install}`, {
      details: { packages: packages.map((peer) => ({ ...peer })), install },
      cause,
    });
  }
}

interface Config extends ReturnType<typeof storeAddress> {
  endpoint: string | undefined;
  region: string;
  forcePathStyle: boolean | undefined;
  conditionalWrites: boolean;
  cacheControl: string | undefined;
  shown: string;
}

const expiredMessage = (store: string, operation: string, identity: string) =>
  `The credential for ${store} has expired (${operation} as ${identity})`;

function parseUri(uri: URL): Config {
  const shown = `s3://${uri.host}${uri.pathname}`;
  const bad = (message: string) =>
    new StoreError("invalid_input", message, { details: { uri: shown } });
  if (uri.username !== "" || uri.password !== "") {
    throw bad("An s3 store URI takes no username or password");
  }
  if (uri.hash !== "" || uri.href.includes("#")) throw bad("An s3 store URI takes no fragment");
  if (uri.host === "") throw bad("An s3 store URI names a bucket: s3://<bucket>/<prefix>");
  for (const key of uri.searchParams.keys()) {
    if (!ALLOWED_PARAMS.has(key)) {
      throw bad(
        `An s3 store URI takes the options endpoint, region, forcePathStyle, conditionalWrites and cacheControl, not ${key}`,
      );
    }
  }
  const endpoint = uri.searchParams.get("endpoint") ?? undefined;
  if (endpoint !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(endpoint);
    } catch {
      parsed = undefined;
    }
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
      throw bad("The endpoint option is an http or https URL");
    }
  }
  const style = uri.searchParams.get("forcePathStyle");
  if (style !== null && style !== "true" && style !== "false") {
    throw bad("The forcePathStyle option is true or false");
  }
  const conditional = uri.searchParams.get("conditionalWrites");
  if (conditional !== null && conditional !== "true" && conditional !== "false") {
    throw bad("The conditionalWrites option is true or false");
  }
  const cache = uri.searchParams.get("cacheControl");
  if (cache !== null && cache !== "immutable") {
    throw bad("The cacheControl option is immutable");
  }
  const region = uri.searchParams.get("region") || (endpoint ? "auto" : "us-east-1");
  let address: ReturnType<typeof storeAddress>;
  try {
    address = storeAddress(uri);
  } catch {
    throw bad("An s3 store URI's prefix is not valid percent-encoding");
  }
  return {
    ...address,
    endpoint,
    region,
    forcePathStyle: style === null ? undefined : style === "true",
    conditionalWrites: conditional !== "false",
    cacheControl: cache === null ? undefined : IMMUTABLE_CACHE_CONTROL,
    shown,
  };
}

interface SdkErrorShape {
  name?: string;
  Code?: string;
  $metadata?: { httpStatusCode?: number };
  cause?: unknown;
}

function mapError(
  error: unknown,
  info: { store: string; operation: string; identity: string; mayBeAbsent?: boolean },
): StoreError {
  for (let e = error, depth = 0; e && depth < 5; depth++) {
    if (e instanceof StoreError) {
      // The credentials provider runs inside an SDK call: name the call it failed, not the provider.
      if (e.details.operation !== "credentials") return e;
      const who = typeof e.details.identity === "string" ? e.details.identity : info.identity;
      const message =
        e.kind === "expired" ? expiredMessage(info.store, info.operation, who) : e.message;
      return new StoreError(e.kind, message, {
        details: { ...e.details, operation: info.operation },
        cause: e.cause,
      });
    }
    e = (e as SdkErrorShape).cause;
  }
  const sdk = (error ?? {}) as SdkErrorShape;
  const status = sdk.$metadata?.httpStatusCode;
  const code = sdk.Code ?? sdk.name;
  const names = new Set([sdk.name, sdk.Code]);
  const has = (...candidates: string[]) => candidates.some((c) => names.has(c));
  let kind: StoreErrorKind = "unavailable";
  let what = "The store failed";
  if (has("ExpiredToken", "ExpiredTokenException", "TokenRefreshRequired")) {
    kind = "expired";
    what = "The credential has expired";
  } else if (has("InvalidAccessKeyId", "SignatureDoesNotMatch")) {
    kind = "unauthenticated";
    what = "The store did not accept the credential";
  } else if (status === 403 || has("AccessDenied")) {
    kind = "forbidden";
    what = "The store refused the call";
  } else if (status === 404 || has("NoSuchKey", "NotFound", "NoSuchBucket")) {
    kind = "not_found";
    what = "The store has no such object";
  }
  const details: Record<string, unknown> = {
    store: info.store,
    operation: info.operation,
    identity: info.identity,
    status,
    code,
  };
  if (kind === "forbidden" && info.mayBeAbsent) details.mayBeAbsent = true;
  const message = error instanceof Error ? error.message : String(error);
  return new StoreError(
    kind,
    `${what} (${info.operation} on ${info.store} as ${info.identity}): ${message}`,
    {
      details,
      cause: error,
    },
  );
}

const IDLE_TIMEOUT = "IdleTimeoutError";

const statusOf = (error: unknown): number | undefined =>
  (error as SdkErrorShape | null)?.$metadata?.httpStatusCode;

async function readText(body: unknown): Promise<string> {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  const chunks: Uint8Array[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
    chunks.push(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Serves `s3://<bucket>/<prefix>` on AWS's SDK; an `endpoint` option reaches Cloudflare R2. */
export function createS3Adapter(
  options: {
    requestHandler?: unknown;
    /** @internal For tests: the largest original copied by one CopyObject; larger ones copy in parts. */
    copyMaxBytes?: number;
    /** @internal For tests: the size of each part of a multipart copy. */
    copyPartBytes?: number;
  } = {},
): StoreAdapter {
  return {
    scheme: "s3",
    async open(uri: URL, context: AdapterContext): Promise<StoreBackend> {
      const config = parseUri(uri);
      const sdk = await loadSdk();
      return openBackend(config, sdk, context, options.requestHandler, {
        maxBytes: options.copyMaxBytes ?? COPY_MAX_BYTES,
        partBytes: options.copyPartBytes ?? COPY_PART_BYTES,
      });
    },
  };
}

async function openBackend(
  config: Config,
  sdk: Sdk,
  context: AdapterContext,
  requestHandler: unknown,
  copyLimits: { maxBytes: number; partBytes: number } = {
    maxBytes: COPY_MAX_BYTES,
    partBytes: COPY_PART_BYTES,
  },
): Promise<ListingRemovalBackend> {
  const { bucket, blobRoot: listPrefix, metadataRoot: metadataPrefix, shown } = config;
  const accepts: CredentialKind[] = ["key", "profile", "identity"];
  const ask = async (operation: string) => {
    const answer = await context.credential({ accepts, operations: OPERATIONS });
    if (!answer) {
      throw new StoreError(
        "unauthenticated",
        `The s3 store ${shown} needs a credential; accepted kinds: ${accepts.join(", ")}`,
        { details: { store: shown, operation, identity: "anonymous", accepts } },
      );
    }
    if (answer.kind === "profile" || answer.kind === "identity") return answer;
    if (answer.kind !== "key") {
      throw new StoreError("credential_failed", `An s3 store accepts ${accepts.join(", ")}`, {
        details: { store: shown, operation, accepts, kind: answer.kind },
      });
    }
    const details = { store: shown, operation, identity: answer.id };
    const expiry = credentialExpiry(answer.expiresAt, details);
    if (expiry !== undefined && expiry <= Date.now()) {
      throw new StoreError("expired", expiredMessage(shown, operation, answer.id), { details });
    }
    return answer;
  };

  const initial = await ask("open");
  const federated = initial.kind !== "key" ? initial : undefined;
  const provider = federated && (await loadProvider(federated));
  const guidance =
    initial.kind === "profile"
      ? `Sign in again to AWS profile "${initial.profile}".`
      : "Restore the AWS platform identity credentials.";
  const label = federated?.identity ?? (initial.kind === "profile" ? initial.profile : undefined);
  const expired = (operation: string, identity: string, details?: Record<string, unknown>) =>
    new StoreError("expired", `${expiredMessage(shown, operation, identity)}. ${guidance}`, {
      details: { ...details, store: shown, operation, identity },
    });
  async function resolveKey(operation: string, options?: RefreshOptions): Promise<KeyAnswer> {
    if (!provider) {
      const next = await ask(operation);
      if (next.kind !== "key")
        throw new StoreError("credential_failed", "Expected a replacement key");
      return next;
    }
    try {
      const key = await provider(options);
      if (!key.expiration || key.expiration.getTime() > Date.now()) {
        return {
          kind: "key",
          id: key.accessKeyId,
          secret: key.secretAccessKey,
          sessionToken: key.sessionToken,
          expiresAt: key.expiration,
        };
      }
    } catch (error) {
      // Provider diagnostics can contain private sign-in information, so none is passed on.
      if (operation === "open" && foundNoCredential(error)) {
        const where =
          initial.kind === "profile"
            ? `The AWS profile "${initial.profile}" does not exist or holds no credential`
            : "No AWS credential was found in the environment, the shared AWS files or the platform";
        throw new StoreError("unauthenticated", `${where} (open on ${shown})`, {
          details: { store: shown, operation, identity: label ?? "AWS platform identity" },
        });
      }
    }
    throw expired(operation, label ?? "AWS platform identity");
  }
  let current = initial.kind === "key" ? initial : await resolveKey("open");
  const credentials = async (options?: RefreshOptions) => {
    if (
      (provider && options?.forceRefresh) ||
      (current.expiresAt !== undefined && current.expiresAt.getTime() <= Date.now())
    ) {
      current = await resolveKey("credentials", options);
    }
    return {
      accessKeyId: current.id,
      secretAccessKey: current.secret,
      ...(current.sessionToken === undefined ? {} : { sessionToken: current.sessionToken }),
      ...(current.expiresAt === undefined ? {} : { expiration: current.expiresAt }),
    };
  };

  const idleTimeoutMs = context.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const hasEndpoint = config.endpoint !== undefined;
  const client: Client = new sdk.s3.S3Client({
    region: config.region,
    credentials,
    retryMode: "standard",
    ...(hasEndpoint ? { endpoint: config.endpoint } : {}),
    ...(config.forcePathStyle === undefined ? {} : { forcePathStyle: config.forcePathStyle }),
    // socketTimeout is the transport's socket-inactivity timeout: a transfer that keeps moving is never cut off.
    // (requestTimeout is a total timeout and is left unset.)
    requestHandler: (requestHandler === undefined
      ? { socketTimeout: idleTimeoutMs, connectionTimeout: idleTimeoutMs }
      : requestHandler) as never,
    ...(hasEndpoint
      ? {
          requestChecksumCalculation: "WHEN_REQUIRED" as const,
          responseChecksumValidation: "WHEN_REQUIRED" as const,
        }
      : {}),
  });

  const keyOf = (hash: string) => listPrefix + hash;

  // Original copies must rewrite even a held blob so sweep sees a fresh write before the entry.
  const createOnly = config.conditionalWrites ? { IfNoneMatch: "*" } : {};

  // The SDK retries a TimeoutError, which would turn one idle period into several. This sits just outside the
  // transport, inside the retry loop, and renames the error to one the retry decider treats as final.
  if (requestHandler === undefined) {
    client.middlewareStack.add(
      (next) => async (args) => {
        try {
          return await next(args);
        } catch (error) {
          if ((error as { name?: string } | null)?.name !== "TimeoutError") throw error;
          throw Object.assign(new Error((error as Error).message), {
            name: IDLE_TIMEOUT,
            idleCause: error,
          });
        }
      },
      { step: "deserialize", name: "grovestoreIdleTimeout", priority: "high" },
    );
  }

  const fail = (error: unknown, operation: string, mayBeAbsent = false, signal?: AbortSignal) => {
    if (signal?.aborted) return signal.reason;
    const identity = label ?? current.id;
    const name = (error as { name?: string } | null)?.name;
    if (name === IDLE_TIMEOUT || (name === "TimeoutError" && requestHandler === undefined)) {
      return new StoreError(
        "unavailable",
        `The store did not answer within ${idleTimeoutMs} ms (${operation} on ${shown} as ${identity})`,
        {
          details: { store: shown, operation, identity, timeoutMs: idleTimeoutMs },
          cause: error,
        },
      );
    }
    const mapped = mapError(error, { store: shown, operation, identity, mayBeAbsent });
    return provider && mapped.kind === "expired"
      ? expired(operation, identity, mapped.details)
      : mapped;
  };

  /** The stored object's size, or undefined when it is absent or the HEAD fails. */
  async function storedSize(key: string, signal?: AbortSignal): Promise<number | undefined> {
    try {
      return (
        await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: signal,
        })
      ).ContentLength;
    } catch {
      return undefined;
    }
  }

  /**
   * The stored object's size, or undefined when the HEAD answers 404. Any other failure fails the put: without
   * conditional writes this HEAD is the only thing that refuses an overwrite, so a HEAD that cannot tell is no
   * licence to upload. A 403 carries details.mayBeAbsent, as a bucket that denies listing answers 403 for an absent key.
   */
  async function heldSize(key: string, signal?: AbortSignal): Promise<number | undefined> {
    try {
      return (
        await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: signal,
        })
      ).ContentLength;
    } catch (error) {
      if (!signal?.aborted && statusOf(error) === 404) return undefined;
      throw fail(error, "put", statusOf(error) === 403, signal);
    }
  }

  // lib-storage sends without a signal. Parts and single puts get the caller's, so an abort cuts them off;
  // CreateMultipartUpload, Complete and AbortMultipartUpload get `settle`, which ends them ABORT_SETTLE_MS after the
  // abort: the upload is not left half-known while the server answers, and a server that stopped answering cannot
  // hold the aborted call open. lib-storage takes @aws-sdk/client-s3 as a peer, so its commands are sdk.s3's classes.
  function uploadClient(signal: AbortSignal | undefined, settle: AbortSignal | undefined): Client {
    if (!signal) return client;
    const wrapped = Object.create(client) as Client;
    wrapped.send = ((command: object, options?: object) =>
      client.send(command as never, {
        ...options,
        abortSignal:
          command instanceof sdk.s3.PutObjectCommand || command instanceof sdk.s3.UploadPartCommand
            ? signal
            : settle,
      })) as never;
    return wrapped;
  }

  /** A signal that ends ABORT_SETTLE_MS after `signal` aborts, for the requests an aborted write still sends. */
  function settleAfter(signal: AbortSignal | undefined) {
    if (!signal) return { settle: undefined, dispose: () => {} };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      timer = setTimeout(() => controller.abort(signal.reason), ABORT_SETTLE_MS);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    return {
      settle: controller.signal,
      dispose: () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      },
    };
  }

  function damaged(key: string, size: number, actualSize: number | undefined, status?: number) {
    return new StoreError(
      "hash_mismatch",
      `The object ${key} in ${shown} exists with a different size, so it is damaged; remove it and store the blob again`,
      {
        details: {
          store: shown,
          operation: "put",
          identity: current.id,
          ...(status === undefined ? {} : { status }),
          size,
          actualSize,
        },
      },
    );
  }

  async function confirmHeldSize(key: string, size: number, signal?: AbortSignal) {
    let head: { ContentLength?: number };
    try {
      head = await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: signal,
      });
    } catch (error) {
      const failure = fail(error, "put", statusOf(error) === 403, signal);
      if (!signal?.aborted && statusOf(error) === 404 && failure instanceof StoreError) {
        throw new StoreError(
          "not_found",
          `The object ${key} in ${shown} disappeared during the write. Retry the upload.`,
          {
            details: failure.details,
            cause: error,
          },
        );
      }
      throw failure;
    }
    if (head.ContentLength !== size) throw damaged(key, size, head.ContentLength, 412);
  }

  /** Resolves true when the object was already held at this size, false when this call wrote it. */
  async function place(
    hash: string,
    source: StreamSource,
    size: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const key = keyOf(hash);
    signal?.throwIfAborted();
    // Above one part, ask first: the 412 for a held key comes only after every part was sent.
    // Without conditional writes nothing else refuses an overwrite, so ask first at every size.
    if (size > PART_BYTES || !config.conditionalWrites) {
      const held = config.conditionalWrites
        ? await storedSize(key, signal)
        : await heldSize(key, signal);
      if (held === size) {
        await drain(source());
        return true;
      }
      if (held !== undefined && !config.conditionalWrites) throw damaged(key, size, held);
    }
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const body = Readable.fromWeb(source() as unknown as NodeWebStream);
      const { settle, dispose } = settleAfter(signal);
      const up = new sdk.storage.Upload({
        client: uploadClient(signal, settle),
        params: {
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: size,
          ...createOnly,
          ...(config.cacheControl === undefined ? {} : { CacheControl: config.cacheControl }),
        },
        leavePartsOnError: false,
      });
      try {
        await up.done();
        return false;
      } catch (error) {
        body.destroy();
        if (signal?.aborted) {
          // The server may have committed before the abort took effect: an object of this size is success.
          if ((await storedSize(key, AbortSignal.timeout(ABORT_SETTLE_MS))) === size) return false;
          throw signal.reason;
        }
        if (error instanceof StoreError) throw fail(error, "put");
        const status = statusOf(error);
        // A server may answer 412 before it reads the body and close the socket, and the client may see the
        // reset (ECONNRESET, EPIPE) and never the 412: a write that got no answer succeeded if the object is there.
        if (status === undefined && (await storedSize(key, signal)) === size) return true;
        if (status === 412) {
          await confirmHeldSize(key, size, signal);
          return true;
        }
        if (status === 409) {
          if (attempt === 1) continue;
          throw new StoreError(
            "unavailable",
            `The write of ${key} in ${shown} conflicted twice with a delete`,
            {
              details: { store: shown, operation: "put", identity: current.id, status },
              cause: error,
            },
          );
        }
        throw fail(error, "put");
      } finally {
        dispose();
      }
    }
  }

  /** Copies the held object onto itself with its attributes re-sent, which makes its write time current. False when it is gone. */
  async function touch(hash: string, size: number, signal?: AbortSignal): Promise<boolean> {
    const key = keyOf(hash);
    try {
      const head = await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: signal,
      });
      const length = head.ContentLength ?? size;
      const source = `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
      const attributes = {
        ...(head.ContentType !== undefined ? { ContentType: head.ContentType } : {}),
        ...(head.CacheControl !== undefined ? { CacheControl: head.CacheControl } : {}),
        ...(head.ContentDisposition !== undefined
          ? { ContentDisposition: head.ContentDisposition }
          : {}),
        ...(head.ContentEncoding !== undefined ? { ContentEncoding: head.ContentEncoding } : {}),
        ...(head.ContentLanguage !== undefined ? { ContentLanguage: head.ContentLanguage } : {}),
        ...(head.Metadata !== undefined ? { Metadata: head.Metadata } : {}),
        ...(head.StorageClass !== undefined ? { StorageClass: head.StorageClass } : {}),
        ...(head.ServerSideEncryption !== undefined
          ? { ServerSideEncryption: head.ServerSideEncryption }
          : {}),
        ...(head.SSEKMSKeyId !== undefined ? { SSEKMSKeyId: head.SSEKMSKeyId } : {}),
        ...(head.BucketKeyEnabled !== undefined ? { BucketKeyEnabled: head.BucketKeyEnabled } : {}),
      };
      if (length > copyLimits.maxBytes) {
        const ifMatch = { CopySourceIfMatch: writeIdentity(head, "put").etag };
        try {
          await copyInParts(source, ifMatch, hash, length, signal, attributes);
        } catch (error) {
          // A competing rewrite renewed the blob, unless deletion has since won.
          if (!signal?.aborted && statusOf(error) === 412) return exists(hash, "put", signal);
          throw error;
        }
        return true;
      }
      await client.send(
        new sdk.s3.CopyObjectCommand({
          Bucket: bucket,
          Key: key,
          CopySource: source,
          MetadataDirective: "REPLACE",
          ...attributes,
        }),
        { abortSignal: signal },
      );
      return true;
    } catch (error) {
      if (error instanceof StoreError) throw error;
      if (!signal?.aborted && statusOf(error) === 404) return false;
      throw fail(error, "put", false, signal);
    }
  }

  async function upload(
    hash: string,
    source: StreamSource,
    size: number,
    signal?: AbortSignal,
    refresh?: boolean,
  ): Promise<"held" | undefined> {
    // A sweep can delete the object between the finding and the copy: write it again, once.
    for (let round = 0; ; round++) {
      const held = await place(hash, source, size, signal);
      if (!held) return;
      if (!refresh || (await touch(hash, size, signal))) return "held";
      if (round === 1) {
        throw new StoreError(
          "unavailable",
          `The object ${keyOf(hash)} in ${shown} was deleted again while it was refreshed`,
          { details: { store: shown, operation: "put", identity: current.id } },
        );
      }
    }
  }

  async function getStream(
    hash: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream<Uint8Array>> {
    let out: import("@aws-sdk/client-s3").GetObjectCommandOutput;
    try {
      out = await client.send(new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: keyOf(hash) }), {
        abortSignal: signal,
      });
    } catch (error) {
      throw fail(error, "get", false, signal);
    }
    if (!out.Body) throw fail(new Error("The store answered with no body"), "get");
    return timedBody(out.Body, signal);
  }

  /** The body as a web stream that fails an idle pending read and ends with the abort's reason. */
  function timedBody(
    outBody: NonNullable<import("@aws-sdk/client-s3").GetObjectCommandOutput["Body"]>,
    signal: AbortSignal | undefined,
  ): ReadableStream<Uint8Array> {
    const body = outBody as unknown as { destroy?: (reason?: unknown) => void };
    const reader = outBody
      .transformToWebStream()
      .getReader() as ReadableStreamDefaultReader<Uint8Array>;
    // Only a pending read can go idle: the socket timeout is off while the consumer is not reading.
    const socket = (outBody as unknown as { socket?: { setTimeout(ms: number): unknown } | null })
      .socket;
    socket?.setTimeout(0);
    const onAbort = () => body.destroy?.(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          socket?.setTimeout(idleTimeoutMs);
          const next = await reader.read().finally(() => socket?.setTimeout(0));
          if (next.done) {
            signal?.removeEventListener("abort", onAbort);
            controller.close();
          } else controller.enqueue(next.value);
        } catch (error) {
          signal?.removeEventListener("abort", onAbort);
          controller.error(fail(error, "get", false, signal));
        }
      },
      cancel(reason) {
        signal?.removeEventListener("abort", onAbort);
        body.destroy?.();
        return reader.cancel(reason).catch(() => {});
      },
    });
  }

  async function getRange(
    hash: string,
    { offset, length }: ByteRange,
    signal?: AbortSignal,
  ): Promise<RangeRead> {
    const last = length === undefined ? "" : offset + length - 1;
    let out: import("@aws-sdk/client-s3").GetObjectCommandOutput;
    try {
      out = await client.send(
        new sdk.s3.GetObjectCommand({
          Bucket: bucket,
          Key: keyOf(hash),
          Range: `bytes=${offset}-${last}`,
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (statusOf(error) === 416) return { stream: new Blob([]).stream(), start: offset };
      throw fail(error, "get", false, signal);
    }
    if (!out.Body) throw fail(new Error("The store answered with no body"), "get");
    const first = /^bytes (\d+)-/.exec(out.ContentRange ?? "")?.[1];
    return {
      stream: timedBody(out.Body, signal),
      start: first === undefined ? 0 : Number(first),
    };
  }

  async function inspect(hash: string, operation: string, signal?: AbortSignal) {
    try {
      return await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: keyOf(hash) }), {
        abortSignal: signal,
      });
    } catch (error) {
      const status = statusOf(error);
      if (signal?.aborted) throw signal.reason;
      if (status === 404) return undefined;
      if (status !== 400 && status !== 403) throw fail(error, operation, true);
    }
    // A HEAD reply has no body, so the SDK cannot name the error; a ranged GET gets one.
    try {
      const out = await client.send(
        new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: keyOf(hash), Range: "bytes=0-0" }),
        { abortSignal: signal },
      );
      (out.Body as { destroy?: () => void } | undefined)?.destroy?.();
      return out;
    } catch (error) {
      const status = statusOf(error);
      if (signal?.aborted) throw signal.reason;
      // 416 to `bytes=0-0` is the one reply that says the blob is empty.
      if (status === 416) return { ContentLength: 0 };
      if (status === 404) return undefined;
      throw fail(error, operation, true);
    }
  }

  async function exists(hash: string, operation: string, signal?: AbortSignal) {
    return (await inspect(hash, operation, signal)) !== undefined;
  }

  function writeIdentity(item: { LastModified?: Date; ETag?: string }, operation: string) {
    const modifiedAt = item.LastModified?.getTime();
    if (
      modifiedAt === undefined ||
      !Number.isFinite(modifiedAt) ||
      !item.ETag ||
      item.ETag === "*"
    ) {
      throw fail(new Error("The store returned no usable write identity"), operation);
    }
    return { modifiedAt, etag: item.ETag };
  }

  const directoryBucket = bucket.endsWith("--x-s3");

  function nextPage(
    truncated: boolean | undefined,
    next: string | undefined,
    previous: string | undefined,
    partCount?: number,
  ) {
    // Some gateways omit the flag and echo the last part marker even on an empty page.
    const more = truncated ?? (partCount !== 0 && !!next);
    return continuation(more, next, previous, {
      store: shown,
      identity: current.id,
      operation: partCount === undefined ? "list" : "put",
    });
  }

  async function* objects(prefix = listPrefix, signal?: AbortSignal, startAfter?: string) {
    let token: string | undefined;
    do {
      signal?.throwIfAborted();
      let page: import("@aws-sdk/client-s3").ListObjectsV2CommandOutput;
      try {
        page = await client.send(
          new sdk.s3.ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: token,
            ...(token === undefined && startAfter !== undefined ? { StartAfter: startAfter } : {}),
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw fail(error, "list", false, signal);
      }
      token = nextPage(page.IsTruncated, page.NextContinuationToken, token);
      for (const item of page.Contents ?? []) {
        const name = item.Key?.slice(listPrefix.length);
        if (name !== undefined && HASH.test(name)) yield { hash: name, item };
      }
    } while (token !== undefined);
  }

  async function currentIdentity(hash: string, signal?: AbortSignal) {
    // HEAD loses fractional seconds. Directory buckets accept only slash-ended list prefixes.
    for await (const entry of objects(directoryBucket ? listPrefix : keyOf(hash), signal)) {
      if (entry.hash === hash) return writeIdentity(entry.item, "remove");
    }
    return undefined;
  }

  async function prepareDelete(
    hash: string,
    condition: RemoveCondition,
    signal: AbortSignal | undefined,
    deferred: boolean,
  ): Promise<PreparedRemoval> {
    const identity = await currentIdentity(hash, signal);
    if (!identity) return async () => ({ status: "kept", reason: "missing" });
    const reason = checkRemoveCondition(identity, condition);
    if (reason) return async () => ({ status: "kept", reason });
    return async (signal) => {
      // A same-content refresh can keep the ETag while other removals run.
      // HEAD reports whole seconds. Directory buckets check the time on DELETE.
      if (deferred && !directoryBucket) {
        const head = await inspect(hash, "remove", signal);
        if (!head) return { status: "kept", reason: "missing" };
        const current = writeIdentity("LastModified" in head ? head : {}, "remove");
        if (Math.floor(current.modifiedAt / 1000) !== Math.floor(identity.modifiedAt / 1000))
          return { status: "kept", reason: "changed" };
      }
      try {
        await client.send(
          new sdk.s3.DeleteObjectCommand({
            Bucket: bucket,
            Key: keyOf(hash),
            IfMatch: identity.etag,
            ...(directoryBucket ? { IfMatchLastModifiedTime: new Date(identity.modifiedAt) } : {}),
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        const status = statusOf(error);
        if (status === 404) return { status: "kept", reason: "missing" };
        if (status === 412) return { status: "kept", reason: "changed" };
        throw fail(error, "remove");
      }
      return { status: "removed" };
    };
  }

  async function callerArn(signal?: AbortSignal): Promise<string | undefined> {
    const stsRegion = config.region === "auto" ? "us-east-1" : config.region;
    const hostname = `sts.${stsRegion}.amazonaws.com`;
    const body = "Action=GetCallerIdentity&Version=2011-06-15";
    const signer = await (
      client.config.signer as () => Promise<{
        sign(request: unknown, options: unknown): Promise<unknown>;
      }>
    )();
    const signed = await signer.sign(
      {
        method: "POST",
        protocol: "https:",
        hostname,
        path: "/",
        query: {},
        headers: {
          host: hostname,
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      },
      { signingService: "sts", signingRegion: stsRegion },
    );
    const handler = client.config.requestHandler as unknown as {
      handle(
        request: unknown,
        options?: { abortSignal?: AbortSignal },
      ): Promise<{ response: { statusCode: number; body: unknown } }>;
    };
    const { response } = await handler.handle(signed, { abortSignal: signal });
    const text = await readText(response.body);
    if (response.statusCode !== 200) return undefined;
    return /<Arn>([^<]+)<\/Arn>/.exec(text)?.[1];
  }

  async function versioning(signal?: AbortSignal): Promise<Versioning> {
    try {
      const out = await client.send(new sdk.s3.GetBucketVersioningCommand({ Bucket: bucket }), {
        abortSignal: signal,
      });
      return out.Status === "Enabled" ? "on" : "off";
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const sdkError = error as SdkErrorShape | null;
      return sdkError?.name === "NotImplemented" || sdkError?.Code === "NotImplemented"
        ? "off"
        : "unknown";
    }
  }

  /** Refreshes the credential and shortens a link to the time the credential has left. */
  async function grantLink(operation: "share" | "upload", expiresInS: number) {
    try {
      await credentials();
    } catch (error) {
      throw fail(error, operation);
    }
    const now = Date.now();
    let granted = expiresInS;
    let limited = false;
    if (current.expiresAt !== undefined) {
      const remaining = Math.floor((current.expiresAt.getTime() - now) / 1000);
      if (remaining < 1) {
        throw new StoreError("expired", expiredMessage(shown, operation, current.id), {
          details: { store: shown, operation, identity: current.id },
        });
      }
      if (remaining < expiresInS) {
        granted = remaining;
        limited = true;
      }
    }
    return { now, granted, limited };
  }

  const LINK_HEADERS = ["content-length", "host", "if-none-match", "x-amz-checksum-sha256"];

  async function presignUpload(
    hash: string,
    size: number,
    expiresInS: number,
  ): Promise<UploadLink> {
    const grant = await grantLink("upload", expiresInS);
    const checksum = Buffer.from(hash, "hex").toString("base64");
    let url: string;
    try {
      url = await sdk.presigner.getSignedUrl(
        client,
        new sdk.s3.PutObjectCommand({
          Bucket: bucket,
          Key: keyOf(hash),
          ContentLength: size,
          ChecksumSHA256: checksum,
          IfNoneMatch: "*",
        }),
        {
          expiresIn: grant.granted,
          signingDate: new Date(grant.now),
          unhoistableHeaders: new Set(["x-amz-checksum-sha256"]),
        },
      );
    } catch (error) {
      throw fail(error, "upload");
    }
    const query = new URL(url).searchParams;
    const signed = (query.get("X-Amz-SignedHeaders") ?? "").split(";");
    const stray = [...query.keys()].some((name) => {
      const lower = name.toLowerCase();
      return lower.startsWith("x-amz-checksum-") || lower === "x-amz-sdk-checksum-algorithm";
    });
    if (
      stray ||
      !LINK_HEADERS.every((name) => signed.includes(name)) ||
      signed.some((name) => !LINK_HEADERS.includes(name))
    ) {
      throw new StoreError(
        "unavailable",
        `The SDK signed an upload link for ${shown} that does not bind the size, the hash and the absence of the blob`,
        {
          details: { store: shown, operation: "upload", identity: current.id },
        },
      );
    }
    return {
      url,
      method: "PUT",
      headers: {
        "if-none-match": "*",
        "x-amz-checksum-sha256": checksum,
        // SigV4 never signs cache-control, so the link asks the page to send it but cannot bind it.
        ...(config.cacheControl === undefined ? {} : { "cache-control": config.cacheControl }),
      },
      expiresAt: new Date(grant.now + grant.granted * 1000),
      expiresInS: grant.granted,
      ...(grant.limited ? { limitedBy: "credential" as const } : {}),
    };
  }

  // Parts carry a SHA-256 where the SDK sends flexible checksums; on a custom endpoint (which avoids checksum
  // headers) they carry Content-MD5, and ListParts reports the part's ETag as its MD5. A bucket whose default
  // encryption is SSE-KMS makes ETags opaque, so there a part would read as changed.
  const partChecksums = !hasEndpoint;
  const base64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");
  const noSuchUpload = (error: unknown) =>
    (error as { name?: string; Code?: string } | null)?.name === "NoSuchUpload" ||
    (error as { Code?: string } | null)?.Code === "NoSuchUpload";
  const partsFail = (error: unknown, signal?: AbortSignal) =>
    noSuchUpload(error)
      ? new StoreError("not_found", "The upload is not in the store", {
          details: { store: shown, operation: "put", identity: current.id, code: "NoSuchUpload" },
          cause: error,
        })
      : fail(error, "put", false, signal);

  async function listAll(hash: string, id: string, signal?: AbortSignal) {
    const out: {
      number: number;
      size: number;
      etag?: string;
      sha256?: string;
    }[] = [];
    let marker: string | undefined;
    for (;;) {
      signal?.throwIfAborted();
      let page: import("@aws-sdk/client-s3").ListPartsCommandOutput;
      try {
        page = await client.send(
          new sdk.s3.ListPartsCommand({
            Bucket: bucket,
            Key: keyOf(hash),
            UploadId: id,
            ...(marker === undefined ? {} : { PartNumberMarker: marker }),
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw partsFail(error, signal);
      }
      for (const part of page.Parts ?? []) {
        if (part.PartNumber === undefined) continue;
        out.push({
          number: part.PartNumber,
          size: part.Size ?? 0,
          ...(part.ETag === undefined ? {} : { etag: part.ETag }),
          ...(part.ChecksumSHA256 === undefined
            ? {}
            : { sha256: Buffer.from(part.ChecksumSHA256, "base64").toString("hex") }),
        });
      }
      marker = nextPage(
        page.IsTruncated,
        page.NextPartNumberMarker,
        marker,
        page.Parts?.length ?? 0,
      );
      if (marker === undefined) return out;
    }
  }

  async function abortUpload(hash: string, id: string, signal?: AbortSignal): Promise<boolean> {
    const { settle, dispose } = settleAfter(signal);
    try {
      await client.send(
        new sdk.s3.AbortMultipartUploadCommand({ Bucket: bucket, Key: keyOf(hash), UploadId: id }),
        { abortSignal: settle },
      );
      return true;
    } catch (error) {
      if (noSuchUpload(error)) return true;
      throw partsFail(error, signal);
    } finally {
      dispose();
    }
  }

  async function renewing<T>(
    signal: AbortSignal | undefined,
    attempt: () => Promise<T>,
  ): Promise<T> {
    try {
      return await attempt();
    } catch (error) {
      signal?.throwIfAborted();
      if (
        !provider ||
        !(error instanceof StoreError) ||
        error.kind !== "expired" ||
        !error.details.code
      )
        throw error;
      // Refresh the SDK signer's memoized credentials before replaying the request.
      try {
        const forced = { forceRefresh: true, rejectedAccessKeyId: current.id };
        await client.config.credentials(forced);
      } catch (cause) {
        throw fail(cause, "put", false, signal);
      }
      signal?.throwIfAborted();
      return attempt();
    }
  }

  const parts: PartUpload = {
    minPartBytes: PART_BYTES,
    maxPartBytes: COPY_MAX_BYTES,
    maxParts: 10000,
    removesParts: true,
    begin: (hash, _size, { signal } = {}) =>
      renewing(signal, async () => {
        signal?.throwIfAborted();
        const { settle, dispose } = settleAfter(signal);
        try {
          const answer = await client.send(
            new sdk.s3.CreateMultipartUploadCommand({
              Bucket: bucket,
              Key: keyOf(hash),
              ...(config.cacheControl === undefined ? {} : { CacheControl: config.cacheControl }),
              ...(partChecksums ? { ChecksumAlgorithm: "SHA256" as const } : {}),
            }),
            { abortSignal: settle },
          );
          if (!answer.UploadId) {
            throw new StoreError("unavailable", `The store did not answer with an upload id`, {
              details: { store: shown, operation: "put", identity: current.id },
            });
          }
          return answer.UploadId;
        } catch (error) {
          throw partsFail(error, signal);
        } finally {
          dispose();
        }
      }),
    async listParts(hash, id, { signal } = {}) {
      const listed = await renewing(signal, () => listAll(hash, id, signal));
      return listed.map((part): StoredPart => {
        const md5 = /^"([0-9a-f]{32})"$/.exec(part.etag ?? "")?.[1];
        return {
          number: part.number,
          size: part.size,
          ...(part.sha256 !== undefined ? { sha256: part.sha256 } : md5 ? { md5 } : {}),
        };
      });
    },
    sendPart: (hash, id, part, { signal } = {}) =>
      renewing(signal, async () => {
        signal?.throwIfAborted();
        try {
          await client.send(
            new sdk.s3.UploadPartCommand({
              Bucket: bucket,
              Key: keyOf(hash),
              UploadId: id,
              PartNumber: part.number,
              Body: part.bytes,
              ContentLength: part.bytes.length,
              ...(partChecksums
                ? { ChecksumSHA256: base64(part.sha256) }
                : { ContentMD5: base64(part.md5) }),
            }),
            { abortSignal: signal },
          );
        } catch (error) {
          throw partsFail(error, signal);
        }
      }),
    async complete(hash, id, all, { signal, refresh } = {}) {
      signal?.throwIfAborted();
      const key = keyOf(hash);
      const size = all.reduce((sum, part) => sum + part.size, 0);
      const held = await renewing(signal, async () => {
        if (!config.conditionalWrites) {
          const held = await heldSize(key, signal);
          if (held === size) return true;
          if (held !== undefined) throw damaged(key, size, held);
        }
        const listed = await listAll(hash, id, signal);
        const { settle, dispose } = settleAfter(signal);
        try {
          await client.send(
            new sdk.s3.CompleteMultipartUploadCommand({
              Bucket: bucket,
              Key: key,
              UploadId: id,
              ...createOnly,
              MultipartUpload: {
                Parts: all.map((part) => {
                  const stored = listed.find((item) => item.number === part.number);
                  return {
                    PartNumber: part.number,
                    ...(stored?.etag === undefined ? {} : { ETag: stored.etag }),
                    ...(stored?.sha256 === undefined
                      ? {}
                      : { ChecksumSHA256: base64(stored.sha256) }),
                  };
                }),
              },
            }),
            { abortSignal: settle },
          );
          return false;
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (statusOf(error) === 412) {
            await confirmHeldSize(key, size, signal);
            return true;
          }
          throw partsFail(error, signal);
        } finally {
          dispose();
        }
      });
      if (!held) return;
      await abortUpload(hash, id, signal).catch(() => false);
      if (refresh && !(await renewing(signal, () => touch(hash, size, signal)))) {
        throw new StoreError(
          "unavailable",
          `The object ${key} in ${shown} was deleted while it was refreshed`,
          { details: { store: shown, operation: "put", identity: current.id } },
        );
      }
      return "held";
    },
    abandon: (hash, id, { signal } = {}) => renewing(signal, () => abortUpload(hash, id, signal)),
  };

  const records: RecordStore = {
    maxKeyLength: 1024 - new TextEncoder().encode(metadataPrefix).byteLength,
    async put(key, bytes, { signal } = {}) {
      try {
        await client.send(
          new sdk.s3.PutObjectCommand({ Bucket: bucket, Key: metadataPrefix + key, Body: bytes }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw fail(error, "put", false, signal);
      }
    },
    async get(key, { signal } = {}) {
      try {
        const out = await client.send(
          new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: metadataPrefix + key }),
          { abortSignal: signal },
        );
        return out.Body === undefined
          ? new Uint8Array()
          : await collect(timedBody(out.Body, signal));
      } catch (error) {
        if (error instanceof StoreError || signal?.aborted) throw error;
        if (statusOf(error) === 404 || (error as { name?: string } | null)?.name === "NoSuchKey")
          return undefined;
        throw fail(error, "get", false, signal);
      }
    },
    async list(keyPrefix, { cursor, after, limit, signal } = {}) {
      signal?.throwIfAborted();
      let page: import("@aws-sdk/client-s3").ListObjectsV2CommandOutput;
      try {
        page = await client.send(
          new sdk.s3.ListObjectsV2Command({
            Bucket: bucket,
            Prefix: metadataPrefix + keyPrefix,
            MaxKeys: Math.min(limit ?? 1000, 1000),
            ...(cursor !== undefined
              ? { ContinuationToken: cursor }
              : after !== undefined
                ? { StartAfter: metadataPrefix + after }
                : {}),
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw fail(error, "list", false, signal);
      }
      const keys: string[] = [];
      for (const item of page.Contents ?? []) {
        const name = item.Key?.slice(metadataPrefix.length);
        if (name === undefined) continue;
        keys.push(name);
      }
      const next = nextPage(page.IsTruncated, page.NextContinuationToken, cursor);
      return next === undefined ? { keys } : { keys, cursor: next };
    },
    async remove(key, { signal } = {}) {
      try {
        await client.send(
          new sdk.s3.DeleteObjectCommand({ Bucket: bucket, Key: metadataPrefix + key }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw fail(error, "remove", false, signal);
      }
    },
  };

  const ownAreas = [listPrefix, metadataPrefix];
  /**
   * Copies an object over CopyObject's limit to the blob under `hash` with UploadPartCopy, each part
   * only while the source still has `ifMatch`'s ETag; a failed part aborts the upload.
   */
  async function copyInParts(
    source: string,
    ifMatch: { CopySourceIfMatch?: string },
    hash: string,
    size: number,
    signal: AbortSignal | undefined,
    renewalAttributes?: Omit<
      import("@aws-sdk/client-s3").CreateMultipartUploadCommandInput,
      "Bucket" | "Key"
    >,
  ): Promise<void> {
    const key = keyOf(hash);
    const partBytes = Math.max(copyLimits.partBytes, Math.ceil(size / COPY_MAX_PARTS));
    let id: string | undefined;
    {
      const { settle, dispose } = settleAfter(signal);
      try {
        id = (
          await client.send(
            new sdk.s3.CreateMultipartUploadCommand({
              Bucket: bucket,
              Key: key,
              ...(renewalAttributes ??
                (config.cacheControl === undefined ? {} : { CacheControl: config.cacheControl })),
            }),
            { abortSignal: settle },
          )
        ).UploadId;
      } finally {
        dispose();
      }
    }
    if (!id) {
      throw new StoreError("unavailable", `The store did not answer with an upload id`, {
        details: { store: shown, operation: "put", identity: current.id },
      });
    }
    try {
      const done: { PartNumber: number; ETag?: string }[] = [];
      for (let number = 1, start = 0; start < size; number++, start += partBytes) {
        signal?.throwIfAborted();
        const answer = await client.send(
          new sdk.s3.UploadPartCopyCommand({
            Bucket: bucket,
            Key: key,
            UploadId: id,
            PartNumber: number,
            CopySource: source,
            CopySourceRange: `bytes=${start}-${Math.min(start + partBytes, size) - 1}`,
            ...ifMatch,
          }),
          { abortSignal: signal },
        );
        const etag = answer.CopyPartResult?.ETag;
        done.push({ PartNumber: number, ...(etag === undefined ? {} : { ETag: etag }) });
      }
      const { settle, dispose } = settleAfter(signal);
      try {
        await client.send(
          new sdk.s3.CompleteMultipartUploadCommand({
            Bucket: bucket,
            Key: key,
            UploadId: id,
            // Guard a self-copy against replacing a different version. Imports rewrite held blobs.
            ...(renewalAttributes && config.conditionalWrites
              ? { IfMatch: ifMatch.CopySourceIfMatch }
              : {}),
            MultipartUpload: { Parts: done },
          }),
          { abortSignal: settle },
        );
      } finally {
        dispose();
      }
    } catch (error) {
      await abortUpload(hash, id, signal).catch(() => false);
      throw error;
    }
  }
  const originals: OriginalStore = {
    async list(keyPrefix, { cursor, signal } = {}) {
      signal?.throwIfAborted();
      let page: import("@aws-sdk/client-s3").ListObjectsV2CommandOutput;
      try {
        page = await client.send(
          new sdk.s3.ListObjectsV2Command({
            Bucket: bucket,
            Prefix: keyPrefix,
            MaxKeys: 1000,
            ...(cursor !== undefined ? { ContinuationToken: cursor } : {}),
          }),
          { abortSignal: signal },
        );
      } catch (error) {
        throw fail(error, "list", false, signal);
      }
      const items: Original[] = [];
      for (const item of page.Contents ?? []) {
        const key = item.Key;
        if (key === undefined || ownAreas.some((area) => key.startsWith(area))) continue;
        if (isFolderMarker(key, item.Size)) continue;
        items.push({ key, size: item.Size ?? 0, identity: writeIdentity(item, "list") });
      }
      const next = nextPage(page.IsTruncated, page.NextContinuationToken, cursor);
      return next === undefined ? { items } : { items, cursor: next };
    },
    async read(key, { signal } = {}) {
      let out: import("@aws-sdk/client-s3").GetObjectCommandOutput;
      try {
        out = await client.send(new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: signal,
        });
      } catch (error) {
        throw fail(error, "get", false, signal);
      }
      if (!out.Body) throw fail(new Error("The store answered with no body"), "get");
      return {
        stream: timedBody(out.Body, signal),
        identity: writeIdentity(out, "get"),
        size: out.ContentLength ?? 0,
        ...(out.ContentType !== undefined ? { contentType: out.ContentType } : {}),
        ...(out.Metadata !== undefined && Object.keys(out.Metadata).length > 0
          ? { metadata: out.Metadata }
          : {}),
      };
    },
    async copy(key, identity, hash, { signal } = {}) {
      const source = `${bucket}/${key.split("/").map(encodeURIComponent).join("/")}`;
      const ifMatch = identity.etag !== undefined ? { CopySourceIfMatch: identity.etag } : {};
      try {
        const head = await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: signal,
        });
        const size = head.ContentLength ?? 0;
        if (size > copyLimits.maxBytes) {
          await copyInParts(source, ifMatch, hash, size, signal);
          return "copied";
        }
        await client.send(
          new sdk.s3.CopyObjectCommand({
            Bucket: bucket,
            Key: keyOf(hash),
            CopySource: source,
            ...ifMatch,
            MetadataDirective: "REPLACE",
            ...(config.cacheControl === undefined ? {} : { CacheControl: config.cacheControl }),
          }),
          { abortSignal: signal },
        );
        return "copied";
      } catch (error) {
        if (error instanceof StoreError) throw error;
        const status = statusOf(error);
        if (!signal?.aborted && (status === 412 || status === 404)) return "changed";
        throw fail(error, "put", false, signal);
      }
    },
  };

  return {
    parts,
    // Directory buckets list keys out of order and take no StartAfter, so they keep no records or originals.
    ...(directoryBucket ? {} : { records, originals }),
    shareMaxExpiresInS: LINK_MAX_EXPIRES_IN_S,
    uploadMaxExpiresInS: LINK_MAX_EXPIRES_IN_S,
    // Directory buckets list keys out of order and take no StartAfter, so `after` is unsupported there.
    resumesList: !directoryBucket,
    shareResponseHeaders: true,
    async describe({ signal } = {}) {
      signal?.throwIfAborted();
      if (provider) await credentials();
      let identity = label ?? current.id;
      if (!hasEndpoint && !federated?.identity) {
        try {
          identity = (await callerArn(signal)) ?? identity;
        } catch {
          if (signal?.aborted) throw signal.reason;
          identity = label ?? current.id;
        }
      }
      return {
        identity,
        auth: initial.kind,
        expiresAt: federated ? current.expiresAt : undefined,
        versioning: await versioning(signal),
      };
    },
    async get(hash, { signal } = {}) {
      try {
        return await collect(await getStream(hash, signal));
      } catch (error) {
        throw error instanceof StoreError || signal?.aborted ? error : fail(error, "get");
      }
    },
    getStream: (hash, { signal } = {}) => getStream(hash, signal),
    getRange: (hash, range, { signal } = {}) => getRange(hash, range, signal),
    has: (hash, { signal } = {}) => exists(hash, "has", signal),
    async stat(hash, { signal } = {}) {
      const found:
        | { ContentLength?: number; ContentRange?: string; LastModified?: Date }
        | undefined = await inspect(hash, "stat", signal);
      if (!found) {
        throw new StoreError("not_found", `The blob ${hash} is not in ${shown}`, {
          details: { store: shown, operation: "stat", identity: current.id, hash },
        });
      }
      const total = found.ContentRange ? /\/(\d+)$/.exec(found.ContentRange)?.[1] : undefined;
      const size = total !== undefined ? Number(total) : (found.ContentLength ?? Number.NaN);
      if (!Number.isSafeInteger(size)) {
        throw fail(new Error("The store returned no usable blob size"), "stat");
      }
      const modifiedAt = found.LastModified?.getTime();
      return modifiedAt === undefined || !Number.isFinite(modifiedAt)
        ? { size }
        : { size, modifiedAt };
    },
    async put(hash, bytes, { signal, refresh } = {}) {
      const source = () => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
      return renewing(signal, () => upload(hash, source, bytes.byteLength, signal, refresh));
    },
    putStream: (hash, source, { size, signal, refresh }) =>
      upload(hash, source, size, signal, refresh),
    async *list({ signal, after } = {}) {
      const startAfter = after === undefined ? undefined : `${listPrefix}${after}`;
      for await (const { hash } of objects(listPrefix, signal, startAfter))
        if (after === undefined || hash > after) yield hash;
    },
    async *listEntries({ signal, after } = {}) {
      const startAfter = after === undefined ? undefined : `${listPrefix}${after}`;
      for await (const { hash, item } of objects(listPrefix, signal, startAfter)) {
        if (after !== undefined && hash <= after) continue;
        yield { hash, identity: writeIdentity(item, "list"), size: item.Size };
      }
    },
    [REFRESH_HELD]: touch,
    writeIdentity: (hash, options) => currentIdentity(hash, options?.signal),
    [prepareRemoval]: (hash, condition, signal) => prepareDelete(hash, condition, signal, true),
    async removeIf(hash, condition, { signal } = {}) {
      const run = await prepareDelete(hash, condition, signal, false);
      return run(signal);
    },
    async share(hash, { expiresInS, signal, contentType, contentDisposition }) {
      if (!(await exists(hash, "share", signal))) {
        throw new StoreError("not_found", `The blob ${hash} is not in ${shown}`, {
          details: { store: shown, operation: "share", identity: current.id, hash },
        });
      }
      const grant = await grantLink("share", expiresInS);
      let url: string;
      try {
        url = await sdk.presigner.getSignedUrl(
          client,
          new sdk.s3.GetObjectCommand({
            Bucket: bucket,
            Key: keyOf(hash),
            ...(contentType !== undefined && { ResponseContentType: contentType }),
            ...(contentDisposition !== undefined && {
              ResponseContentDisposition: contentDisposition,
            }),
          }),
          { expiresIn: grant.granted, signingDate: new Date(grant.now) },
        );
      } catch (error) {
        throw fail(error, "share");
      }
      return {
        url,
        expiresAt: new Date(grant.now + grant.granted * 1000),
        expiresInS: grant.granted,
        ...(grant.limited ? { limitedBy: "credential" as const } : {}),
      };
    },
    ...(config.conditionalWrites
      ? {
          async uploadLink(
            hash: string,
            { size, expiresInS }: { size: number; expiresInS: number },
          ) {
            return presignUpload(hash, size, expiresInS);
          },
        }
      : {}),
    async remove(hash, { signal } = {}) {
      if (!(await exists(hash, "remove", signal))) return false;
      try {
        await client.send(new sdk.s3.DeleteObjectCommand({ Bucket: bucket, Key: keyOf(hash) }), {
          abortSignal: signal,
        });
      } catch (error) {
        throw fail(error, "remove", false, signal);
      }
      return true;
    },
  };
}

export const s3Adapter: StoreAdapter = createS3Adapter();
