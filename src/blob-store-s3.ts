import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import type {
  AdapterContext,
  CredentialAnswer,
  CredentialKind,
  ByteRange,
  RangeRead,
  StoreAdapter,
  StoreBackend,
  StoreErrorKind,
  StoreOperation,
  StreamSource,
  Versioning,
} from "./blob-store.ts";
import { checkRemoveCondition, drain, StoreError } from "./blob-store.ts";

import { SDK_PACKAGES, installCommand } from "./sdk.ts";

const HASH = /^[0-9a-f]{64}$/;
// Where the SDK switches from one request to a multipart upload.
const PART_BYTES = 5 * 1024 * 1024;
const ALLOWED_PARAMS = new Set(["endpoint", "region", "forcePathStyle"]);
const OPERATIONS: StoreOperation[] = ["put", "get", "has", "list", "remove", "share"];
// SigV4's longest presigned URL: 7 days.
const SHARE_MAX_EXPIRES_IN_S = 604800;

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
    const code = (cause as { code?: string } | null)?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw cause;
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
    const code = (cause as { code?: string } | null)?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw cause;
    const packages = SDK_PACKAGES.s3.base;
    const install = installCommand(packages);
    throw new StoreError("unsupported", `An s3 store needs the AWS SDK. Run ${install}`, {
      details: { packages: packages.map((peer) => ({ ...peer })), install },
      cause,
    });
  }
}

interface Config {
  bucket: string;
  prefix: string;
  endpoint: string | undefined;
  region: string;
  forcePathStyle: boolean | undefined;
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
        `An s3 store URI takes the options endpoint, region and forcePathStyle, not ${key}`,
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
  const region = uri.searchParams.get("region") || (endpoint ? "auto" : "us-east-1");
  // The URL keeps its path percent-encoded; object keys take the decoded segments.
  const segments = uri.pathname.split("/");
  let first = 0;
  let last = segments.length;
  while (first < last && segments[first] === "") first++;
  while (last > first && segments[last - 1] === "") last--;
  let prefix: string;
  try {
    prefix = segments.slice(first, last).map(decodeURIComponent).join("/");
  } catch {
    throw bad("An s3 store URI's prefix is not valid percent-encoding");
  }
  return {
    bucket: uri.host,
    prefix,
    endpoint,
    region,
    forcePathStyle: style === null ? undefined : style === "true",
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

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) chunks.push(chunk);
  return new Uint8Array(Buffer.concat(chunks));
}

/** Serves `s3://<bucket>/<prefix>` on AWS's SDK; an `endpoint` option reaches Cloudflare R2. */
export function createS3Adapter(options: { requestHandler?: unknown } = {}): StoreAdapter {
  return {
    scheme: "s3",
    async open(uri: URL, context: AdapterContext): Promise<StoreBackend> {
      const config = parseUri(uri);
      const sdk = await loadSdk();
      return openBackend(config, sdk, context, options.requestHandler);
    },
  };
}

async function openBackend(
  config: Config,
  sdk: Sdk,
  context: AdapterContext,
  requestHandler: unknown,
): Promise<StoreBackend> {
  const { bucket, prefix, shown } = config;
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
    if (answer.expiresAt !== undefined && answer.expiresAt.getTime() <= Date.now()) {
      throw new StoreError("expired", expiredMessage(shown, operation, answer.id), {
        details: { store: shown, operation, identity: answer.id },
      });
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

  const hasEndpoint = config.endpoint !== undefined;
  const client: Client = new sdk.s3.S3Client({
    region: config.region,
    credentials,
    retryMode: "standard",
    ...(hasEndpoint ? { endpoint: config.endpoint } : {}),
    ...(config.forcePathStyle === undefined ? {} : { forcePathStyle: config.forcePathStyle }),
    ...(requestHandler === undefined ? {} : { requestHandler: requestHandler as never }),
    ...(hasEndpoint
      ? {
          requestChecksumCalculation: "WHEN_REQUIRED" as const,
          responseChecksumValidation: "WHEN_REQUIRED" as const,
        }
      : {}),
  });

  client.middlewareStack.add(
    (next, middlewareContext) => async (args) => {
      const name = middlewareContext.commandName;
      const req = args.request as { headers?: Record<string, string> };
      if (
        (name === "PutObjectCommand" || name === "CompleteMultipartUploadCommand") &&
        req.headers
      ) {
        req.headers["if-none-match"] = "*";
      }
      return next(args);
    },
    { step: "build", name: "grovestoreIfNoneMatch", override: true },
  );

  const keyOf = (hash: string) => (prefix === "" ? `sha256/${hash}` : `${prefix}/sha256/${hash}`);
  const listPrefix = prefix === "" ? "sha256/" : `${prefix}/sha256/`;
  const fail = (error: unknown, operation: string, mayBeAbsent = false) => {
    const identity = label ?? current.id;
    const mapped = mapError(error, { store: shown, operation, identity, mayBeAbsent });
    return provider && mapped.kind === "expired"
      ? expired(operation, identity, mapped.details)
      : mapped;
  };

  /** The stored object's size, or undefined when it is absent or the HEAD fails. */
  async function storedSize(key: string): Promise<number | undefined> {
    try {
      return (await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key })))
        .ContentLength;
    } catch {
      return undefined;
    }
  }

  async function upload(hash: string, source: StreamSource, size: number): Promise<void> {
    const key = keyOf(hash);
    // Above one part, ask first: the 412 for a held key comes only after every part was sent.
    if (size > PART_BYTES && (await storedSize(key)) === size) return drain(source());
    for (let attempt = 1; ; attempt++) {
      const body = Readable.fromWeb(source() as unknown as NodeWebStream);
      const up = new sdk.storage.Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: body, ContentLength: size },
        leavePartsOnError: false,
      });
      try {
        await up.done();
        return;
      } catch (error) {
        body.destroy();
        if (error instanceof StoreError) throw fail(error, "put");
        const status = statusOf(error);
        // A server may answer 412 before it reads the body and close the socket, and the client may see the
        // reset (ECONNRESET, EPIPE) and never the 412: a write that got no answer succeeded if the object is there.
        if (status === undefined && (await storedSize(key)) === size) return;
        if (status === 412) {
          let head: { ContentLength?: number };
          try {
            head = await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: key }));
          } catch (headError) {
            throw fail(headError, "put");
          }
          if (head.ContentLength === size) return;
          throw new StoreError(
            "hash_mismatch",
            `The object ${key} in ${shown} exists with a different size, so it is damaged; remove it and store the blob again`,
            {
              details: {
                store: shown,
                operation: "put",
                identity: current.id,
                status,
                size,
                actualSize: head.ContentLength,
              },
            },
          );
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
      }
    }
  }

  async function getStream(hash: string): Promise<ReadableStream<Uint8Array>> {
    let out: import("@aws-sdk/client-s3").GetObjectCommandOutput;
    try {
      out = await client.send(new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: keyOf(hash) }));
    } catch (error) {
      throw fail(error, "get");
    }
    if (!out.Body) throw fail(new Error("The store answered with no body"), "get");
    return out.Body.transformToWebStream() as unknown as ReadableStream<Uint8Array>;
  }

  async function getRange(hash: string, { offset, length }: ByteRange): Promise<RangeRead> {
    const last = length === undefined ? "" : offset + length - 1;
    let out: import("@aws-sdk/client-s3").GetObjectCommandOutput;
    try {
      out = await client.send(
        new sdk.s3.GetObjectCommand({
          Bucket: bucket,
          Key: keyOf(hash),
          Range: `bytes=${offset}-${last}`,
        }),
      );
    } catch (error) {
      if (statusOf(error) === 416) return { stream: new Blob([]).stream(), start: offset };
      throw fail(error, "get");
    }
    if (!out.Body) throw fail(new Error("The store answered with no body"), "get");
    const first = /^bytes (\d+)-/.exec(out.ContentRange ?? "")?.[1];
    return {
      stream: out.Body.transformToWebStream() as unknown as ReadableStream<Uint8Array>,
      start: first === undefined ? 0 : Number(first),
    };
  }

  async function inspect(hash: string, operation: string) {
    try {
      return await client.send(new sdk.s3.HeadObjectCommand({ Bucket: bucket, Key: keyOf(hash) }));
    } catch (error) {
      const status = statusOf(error);
      if (status === 404) return undefined;
      if (status !== 400 && status !== 403) throw fail(error, operation, true);
    }
    // A HEAD reply has no body, so the SDK cannot name the error; a ranged GET gets one.
    try {
      const out = await client.send(
        new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: keyOf(hash), Range: "bytes=0-0" }),
      );
      (out.Body as { destroy?: () => void } | undefined)?.destroy?.();
      return out;
    } catch (error) {
      const status = statusOf(error);
      // 416 to `bytes=0-0` is the one reply that says the blob is empty.
      if (status === 416) return { ContentLength: 0 };
      if (status === 404) return undefined;
      throw fail(error, operation, true);
    }
  }

  async function exists(hash: string, operation: string) {
    return (await inspect(hash, operation)) !== undefined;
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

  async function* objects(prefix = listPrefix) {
    let token: string | undefined;
    do {
      let page: import("@aws-sdk/client-s3").ListObjectsV2CommandOutput;
      try {
        page = await client.send(
          new sdk.s3.ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
      } catch (error) {
        throw fail(error, "list");
      }
      for (const item of page.Contents ?? []) {
        const name = item.Key?.slice(listPrefix.length);
        if (name !== undefined && HASH.test(name)) yield { hash: name, item };
      }
      token = page.NextContinuationToken;
    } while (token !== undefined);
  }

  async function currentIdentity(hash: string) {
    // HEAD loses fractional seconds. Directory buckets accept only slash-ended list prefixes.
    for await (const entry of objects(directoryBucket ? listPrefix : keyOf(hash))) {
      if (entry.hash === hash) return writeIdentity(entry.item, "remove");
    }
    return undefined;
  }

  async function callerArn(): Promise<string | undefined> {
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
      handle(request: unknown): Promise<{ response: { statusCode: number; body: unknown } }>;
    };
    const { response } = await handler.handle(signed);
    const text = await readText(response.body);
    if (response.statusCode !== 200) return undefined;
    return /<Arn>([^<]+)<\/Arn>/.exec(text)?.[1];
  }

  async function versioning(): Promise<Versioning> {
    try {
      const out = await client.send(new sdk.s3.GetBucketVersioningCommand({ Bucket: bucket }));
      return out.Status === "Enabled" ? "on" : "off";
    } catch (error) {
      const sdkError = error as SdkErrorShape | null;
      return sdkError?.name === "NotImplemented" || sdkError?.Code === "NotImplemented"
        ? "off"
        : "unknown";
    }
  }

  return {
    shareMaxExpiresInS: SHARE_MAX_EXPIRES_IN_S,
    async describe() {
      if (provider) await credentials();
      let identity = label ?? current.id;
      if (!hasEndpoint && !federated?.identity) {
        try {
          identity = (await callerArn()) ?? identity;
        } catch {
          identity = label ?? current.id;
        }
      }
      return {
        identity,
        auth: initial.kind,
        expiresAt: federated ? current.expiresAt : undefined,
        versioning: await versioning(),
      };
    },
    async get(hash) {
      return collect(await getStream(hash));
    },
    getStream,
    getRange,
    has: (hash) => exists(hash, "has"),
    async stat(hash) {
      const found:
        | { ContentLength?: number; ContentRange?: string; LastModified?: Date }
        | undefined = await inspect(hash, "stat");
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
    async put(hash, bytes) {
      const source = () => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
      try {
        await upload(hash, source, bytes.byteLength);
      } catch (error) {
        if (
          !provider ||
          !(error instanceof StoreError) ||
          error.kind !== "expired" ||
          !error.details.code
        )
          throw error;
        // Refresh the SDK signer's memoized credentials before replaying the conditional upload.
        try {
          const refresh = { forceRefresh: true, rejectedAccessKeyId: current.id };
          await client.config.credentials(refresh);
        } catch (cause) {
          throw fail(cause, "put");
        }
        await upload(hash, source, bytes.byteLength);
      }
    },
    putStream: (hash, source, { size }) => upload(hash, source, size),
    async *list() {
      for await (const { hash } of objects()) yield hash;
    },
    async *listEntries() {
      for await (const { hash, item } of objects())
        yield { hash, identity: writeIdentity(item, "list"), size: item.Size };
    },
    async removeIf(hash, condition) {
      const identity = await currentIdentity(hash);
      if (!identity) return { status: "kept", reason: "missing" };
      const reason = checkRemoveCondition(identity, condition);
      if (reason) return { status: "kept", reason };
      try {
        await client.send(
          new sdk.s3.DeleteObjectCommand({
            Bucket: bucket,
            Key: keyOf(hash),
            IfMatch: identity.etag,
            ...(directoryBucket ? { IfMatchLastModifiedTime: new Date(identity.modifiedAt) } : {}),
          }),
        );
      } catch (error) {
        const status = statusOf(error);
        if (status === 404) return { status: "kept", reason: "missing" };
        if (status === 412) return { status: "kept", reason: "changed" };
        throw fail(error, "remove");
      }
      return { status: "removed" };
    },
    async share(hash, { expiresInS }) {
      if (!(await exists(hash, "share"))) {
        throw new StoreError("not_found", `The blob ${hash} is not in ${shown}`, {
          details: { store: shown, operation: "share", identity: current.id, hash },
        });
      }
      try {
        await credentials();
      } catch (error) {
        throw fail(error, "share");
      }
      const now = Date.now();
      let granted = expiresInS;
      let limited = false;
      if (current.expiresAt !== undefined) {
        const remaining = Math.floor((current.expiresAt.getTime() - now) / 1000);
        if (remaining < 1) {
          throw new StoreError("expired", expiredMessage(shown, "share", current.id), {
            details: { store: shown, operation: "share", identity: current.id },
          });
        }
        if (remaining < expiresInS) {
          granted = remaining;
          limited = true;
        }
      }
      let url: string;
      try {
        url = await sdk.presigner.getSignedUrl(
          client,
          new sdk.s3.GetObjectCommand({ Bucket: bucket, Key: keyOf(hash) }),
          { expiresIn: granted, signingDate: new Date(now) },
        );
      } catch (error) {
        throw fail(error, "share");
      }
      return {
        url,
        expiresAt: new Date(now + granted * 1000),
        expiresInS: granted,
        ...(limited ? { limitedBy: "credential" as const } : {}),
      };
    },
    async remove(hash) {
      if (!(await exists(hash, "remove"))) return false;
      try {
        await client.send(new sdk.s3.DeleteObjectCommand({ Bucket: bucket, Key: keyOf(hash) }));
      } catch (error) {
        throw fail(error, "remove");
      }
      return true;
    },
  };
}

export const s3Adapter: StoreAdapter = createS3Adapter();
