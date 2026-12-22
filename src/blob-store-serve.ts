import {
  type BlobStore,
  contentDispositionFor,
  drain,
  hasLocalFiles,
  isStoreError,
  parseHash,
  type ShareDisposition,
  StoreError,
  streamHead,
} from "./blob-store-core.ts";
import { type FileEntry, type FileStore, filesInternals } from "./blob-store-files.ts";
import { type Claim, isRefusal, isRuleError, rulesOf } from "./blob-store-rules.ts";

/** What a call does: download, list, upload or remove. */
export type ServeOperation = "get" | "list" | "put" | "remove";

/** What `authorize` is asked about. */
export interface ServeCall {
  operation: ServeOperation;
  /** The name (files), the hash (blobs) or the list prefix ("" for none). */
  name: string;
  request: Request;
  /** The declared size of an upload, when known. */
  size?: number;
  /** The declared media type of an upload. */
  contentType?: string;
}

/** What an allowed call may do: names under `prefix`, uploads up to `maxSize` bytes, only these media types (`type/subtype` or `type/*`). */
export interface ServeGrant {
  prefix?: string;
  maxSize?: number;
  contentTypes?: readonly string[];
}

/** The app's permission check: a refusal is false, null or undefined; true or a grant allows the call. */
export type Authorize = (
  call: ServeCall,
) => boolean | ServeGrant | null | undefined | Promise<boolean | ServeGrant | null | undefined>;

/** Options of `serveStore`. */
export interface ServeOptions {
  /** Called for every operation; required. */
  authorize: Authorize;
  /** The path the routes sit under; default "/". */
  basePath?: string;
  /** Other origins allowed to make changes and to read answers; the request's own origin always is. */
  origins?: readonly string[];
  /** Whether downloads are saved or shown; default "attachment". */
  disposition?: ShareDisposition;
  /** Signs completion tokens of direct uploads: a string or bytes of at least 32 bytes. */
  uploadSecret?: string | Uint8Array;
  /** How long an upload link lasts, in seconds; default 900. */
  uploadExpiresInS?: number;
  /**
   * Answers `POST <name>?stored`: an upload whose bytes the store already holds is recorded
   * without sending them. Default false. Turn it on only when a caller allowed to upload may
   * read any bytes whose hash it knows, since naming a hash is enough.
   */
  reuseStored?: boolean;
  /** Called with the original error of every store failure and every 5xx answer. */
  onError?: (error: unknown) => void;
}

const encoder = new TextEncoder();
const GRACE_MS = 3_600_000;
const MAX_LIST = 1000;
const STATUS: Record<string, number> = {
  invalid_input: 400,
  not_found: 404,
  hash_mismatch: 422,
  unsupported: 501,
  unavailable: 503,
  unknown_scheme: 500,
  unauthenticated: 502,
  forbidden: 502,
  credential_failed: 502,
  expired: 502,
};

class Failure extends Error {
  readonly status: number;
  readonly kind: string;
  readonly reason?: string;
  readonly headers?: Record<string, string>;
  constructor(status: number, kind: string, reason?: string, headers?: Record<string, string>) {
    super(`${status} ${kind}`);
    this.status = status;
    this.kind = kind;
    this.reason = reason;
    this.headers = headers;
  }
}

const bad = (reason: string) => new Failure(400, "invalid_input", reason);
const forbidden = (reason: string) => new Failure(403, "forbidden", reason);
const invalid = (message: string) => new StoreError("invalid_input", message);

function base64url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unbase64url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const mediaTypeOf = (raw: string): string => (raw.split(";")[0] as string).trim().toLowerCase();

function typeAllowed(types: readonly string[], raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  const type = mediaTypeOf(raw);
  return types.some((entry) => {
    const allowed = entry.toLowerCase();
    return allowed.endsWith("/*") ? type.startsWith(allowed.slice(0, -1)) : allowed === type;
  });
}

function lengthOf(request: Request): number | undefined {
  const raw = request.headers.get("content-length");
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw bad("bad_length");
  return Number(raw);
}

function tag(hash: string): string {
  return `"${hash}"`;
}

function matchesTag(header: string, etag: string): boolean {
  return header
    .split(",")
    .map((item) => item.trim().replace(/^W\//, ""))
    .some((item) => item === "*" || item === etag);
}

type Range = { start: number; end: number } | "unsatisfiable" | undefined;

function parseRange(header: string, size: number): Range {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return undefined;
  const [first, last] = [match[1] as string, match[2] as string];
  if (first === "") {
    const count = Number(last);
    if (count === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - count), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  return end < start ? undefined : { start, end };
}

/** Turns a blob store (keys are hashes) or a file store from `openFiles` (keys are names) into a `Request` to `Response` handler for download, list, upload and remove; every call passes `options.authorize` first. */
export function serveStore(
  target: BlobStore | FileStore,
  options: ServeOptions,
): (request: Request) => Promise<Response> {
  if (!options || typeof options.authorize !== "function")
    throw invalid("serveStore takes an authorize function");
  const { authorize, disposition, onError } = options;
  const files = filesInternals(target);
  const blobs: BlobStore | undefined =
    files?.store ??
    (typeof (target as BlobStore)?.getStream === "function" ? (target as BlobStore) : undefined);
  if (!blobs) throw invalid("serveStore takes a BlobStore or a FileStore from openFiles");
  const store = blobs;
  const fileStore = target as FileStore;
  const origins = options.origins ?? [];
  let base = options.basePath ?? "/";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const expiresInS = options.uploadExpiresInS ?? 900;
  if (!Number.isSafeInteger(expiresInS) || expiresInS <= 0)
    throw invalid("uploadExpiresInS is a positive integer");
  let secret: Uint8Array | undefined;
  if (options.uploadSecret !== undefined) {
    secret =
      typeof options.uploadSecret === "string"
        ? encoder.encode(options.uploadSecret)
        : options.uploadSecret;
    if (!(secret instanceof Uint8Array) || secret.length < 32)
      throw invalid("uploadSecret is at least 32 bytes");
  }
  let signingKey: Promise<CryptoKey> | undefined;
  const hmacKey = () =>
    // Not cached when the secret is absent: callers check first.
    (signingKey ??= crypto.subtle.importKey(
      "raw",
      secret as Uint8Array<ArrayBuffer>,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    ));

  const reported = new WeakSet<object>();
  const report = (error: unknown) => {
    if (typeof error === "object" && error !== null) {
      if (reported.has(error)) return;
      reported.add(error);
    }
    try {
      onError?.(error);
    } catch {}
  };
  async function viaStore<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      report(error);
      throw error;
    }
  }

  async function allow(call: ServeCall): Promise<ServeGrant> {
    let answer: Awaited<ReturnType<Authorize>>;
    try {
      answer = await authorize(call);
    } catch (error) {
      if (isStoreError(error) && error.kind === "unauthenticated")
        throw new Failure(401, "unauthenticated");
      if (isStoreError(error) && error.kind === "forbidden") throw forbidden("not_allowed");
      throw error;
    }
    if (!answer) throw forbidden("not_allowed");
    const grant = answer === true ? {} : answer;
    if (call.operation !== "list" && !within(grant, call.name)) throw forbidden("outside_prefix");
    if (grant.maxSize !== undefined && call.size !== undefined && call.size > grant.maxSize)
      throw new Failure(413, "invalid_input", "too_large");
    return grant;
  }

  const within = (grant: ServeGrant, text: string) =>
    grant.prefix === undefined || text.startsWith(grant.prefix);

  function checkType(grant: ServeGrant, contentType: string | undefined): void {
    if (grant.contentTypes && !typeAllowed(grant.contentTypes, contentType))
      throw new Failure(415, "invalid_input", "type_not_allowed");
  }

  function checkOrigin(request: Request, url: URL): void {
    const origin = request.headers.get("origin");
    if (origin !== null) {
      if (origin !== url.origin && !origins.includes(origin)) throw forbidden("cross_origin");
      return;
    }
    const site = request.headers.get("sec-fetch-site");
    if (site === "cross-site" || site === "same-site") throw forbidden("cross_origin");
  }

  function keyOf(url: URL): string {
    const path = url.pathname;
    if (path !== base && !path.startsWith(`${base}/`)) throw new Failure(404, "not_found");
    const rest = path.slice(base.length + 1);
    try {
      return rest
        .split("/")
        .map((part) => decodeURIComponent(part))
        .join("/");
    } catch {
      throw bad("bad_encoding");
    }
  }

  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        ...headers,
      },
    });

  function fail(error: unknown): Response {
    if (error instanceof Failure) {
      if (error.status >= 500) report(error);
      const body: { kind: string; reason?: string } = { kind: error.kind };
      if (error.reason !== undefined) body.reason = error.reason;
      return json(error.status, { error: body }, error.headers);
    }
    if (isStoreError(error)) {
      const status = isRuleError(error) ? 422 : (STATUS[error.kind] ?? 500);
      if (status >= 500) report(error);
      const body: { kind: string; reason?: string; rule?: string } = { kind: error.kind };
      if (isRuleError(error)) body.rule = error.rule;
      const reason = error.details.reason;
      if (typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason)) body.reason = reason;
      return json(status, { error: body });
    }
    report(error);
    return json(500, { error: { kind: "internal" } });
  }

  async function readJson(request: Request): Promise<Record<string, unknown>> {
    let value: unknown;
    try {
      value = await request.clone().json();
    } catch {
      throw bad("bad_body");
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad("bad_body");
    return value as Record<string, unknown>;
  }

  async function slurp(body: ReadableStream<Uint8Array> | null, cap?: number): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let count = 0;
    if (body) {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        count += value.length;
        if (cap !== undefined && count > cap) {
          await reader.cancel().catch(() => {});
          throw new Failure(413, "invalid_input", "too_large");
        }
        chunks.push(value);
      }
    }
    const all = new Uint8Array(count);
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    return all;
  }

  function keyName(key: string): string {
    return files ? key : parseHash(key);
  }

  async function list(request: Request, url: URL): Promise<Response> {
    const asked = url.searchParams.get("prefix") ?? "";
    const rawLimit = url.searchParams.get("limit");
    let limit = MAX_LIST;
    if (rawLimit !== null) {
      limit = Number(rawLimit);
      if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > MAX_LIST) throw bad("bad_limit");
    }
    const grant = await allow({ operation: "list", name: asked, request });
    let prefix = asked;
    if (grant.prefix !== undefined) {
      if (url.searchParams.has("prefix") && !asked.startsWith(grant.prefix))
        throw forbidden("outside_prefix");
      if (!asked.startsWith(grant.prefix)) prefix = grant.prefix;
    }
    const entries: unknown[] = [];
    let truncated = false;
    const signal = request.signal;
    await viaStore(async () => {
      if (files) {
        for await (const entry of fileStore.find({ prefix }, { signal })) {
          if (entries.length === limit) {
            truncated = true;
            return;
          }
          entries.push(entry);
        }
        return;
      }
      if (!store.list) throw new StoreError("unsupported", "This store cannot list");
      for await (const hash of store.list({ signal })) {
        if (!hash.startsWith(prefix)) continue;
        if (entries.length === limit) {
          truncated = true;
          return;
        }
        entries.push({ hash });
      }
    });
    return json(200, { entries, truncated });
  }

  async function download(request: Request, key: string, head: boolean): Promise<Response> {
    const name = keyName(key);
    await allow({ operation: "get", name, request });
    const signal = request.signal;
    let hash: string;
    let size: number;
    let contentType = "application/octet-stream";
    let fileName: string | undefined;
    // A compressed entry is sent as its original bytes, read whole through the file store.
    let packed: FileEntry | undefined;
    if (files) {
      const entry = await viaStore(() => fileStore.latest(name, { signal }));
      if (!entry) throw new StoreError("not_found", "No file has this name");
      if (entry.encoding !== undefined) {
        packed = entry;
        hash = entry.originalHash ?? entry.hash;
        size = entry.originalSize ?? entry.size;
      } else ({ hash, size } = entry);
      if (entry.contentType) contentType = entry.contentType;
      fileName = (entry.name ?? name).split("/").pop();
    } else {
      hash = name;
      size = (await viaStore(() => store.stat(hash, { signal }))).size;
    }
    const etag = tag(hash);
    const headers: Record<string, string> = {
      etag,
      "accept-ranges": packed ? "none" : "bytes",
      "cache-control": files ? "private, no-cache" : "private, max-age=31536000, immutable",
    };
    const noneMatch = request.headers.get("if-none-match");
    if (noneMatch !== null && matchesTag(noneMatch, etag))
      return new Response(null, { status: 304, headers });
    Object.assign(headers, {
      "content-type": contentType,
      "content-disposition": contentDispositionFor(disposition ?? "attachment", fileName),
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox",
    });
    if (head)
      return new Response(null, {
        status: 200,
        headers: { ...headers, "content-length": String(size) },
      });
    const rangeHeader = request.headers.get("range");
    const ifRange = request.headers.get("if-range");
    if (
      rangeHeader !== null &&
      (ifRange === null || ifRange.trim() === etag) &&
      !packed &&
      store.getRangeUnverified
    ) {
      const range = parseRange(rangeHeader, size);
      if (range === "unsatisfiable")
        throw new Failure(416, "invalid_input", "range_not_satisfiable", {
          "content-range": `bytes */${size}`,
        });
      if (range) {
        const length = range.end - range.start + 1;
        const stream = await viaStore(() =>
          (store.getRangeUnverified as NonNullable<BlobStore["getRangeUnverified"]>)(
            hash,
            { offset: range.start, length },
            { signal },
          ),
        );
        return new Response(stream, {
          status: 206,
          headers: {
            ...headers,
            "content-length": String(length),
            "content-range": `bytes ${range.start}-${range.end}/${size}`,
          },
        });
      }
    }
    const stream = await viaStore(() =>
      packed ? fileStore.read(packed, { signal }) : store.getStream(hash, { signal }),
    );
    return new Response(stream, {
      status: 200,
      headers: { ...headers, "content-length": String(size) },
    });
  }

  async function put(request: Request, key: string): Promise<Response> {
    const name = keyName(key);
    const length = lengthOf(request);
    const contentType = request.headers.get("content-type")?.trim() || undefined;
    const grant = await allow({ operation: "put", name, request, size: length, contentType });
    checkType(grant, contentType);
    const signal = request.signal;
    if (!files) {
      if (length === undefined) throw new Failure(411, "invalid_input", "length_required");
      const stream = request.body ?? new ReadableStream({ start: (c) => c.close() });
      await viaStore(() => store.putStream(name, stream, { size: length, signal }));
      return json(201, { hash: name, size: length });
    }
    const cap = grant.maxSize;
    const meta = { name, ...(contentType === undefined ? {} : { contentType }), signal };
    if (!hasLocalFiles()) {
      const bytes = await slurp(request.body, cap);
      return json(201, await viaStore(() => fileStore.put(bytes, meta)));
    }
    let count = 0;
    const body = (request.body ?? new Blob([]).stream()).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          count += chunk.length;
          controller.enqueue(chunk);
        },
      }),
    );
    try {
      const entry = await fileStore.put(body, {
        ...meta,
        ...(cap === undefined ? {} : { maxSize: cap }),
      });
      return json(201, entry);
    } catch (error) {
      if (cap !== undefined && count > cap) throw new Failure(413, "invalid_input", "too_large");
      report(error);
      throw error;
    }
  }

  async function remove(request: Request, key: string): Promise<Response> {
    const name = keyName(key);
    await allow({ operation: "remove", name, request });
    const signal = request.signal;
    if (files)
      return json(200, { removed: await viaStore(() => fileStore.removeName(name, { signal })) });
    if (!store.remove) throw new StoreError("unsupported", "This store cannot remove");
    return json(200, {
      removed: await viaStore(() =>
        (store.remove as NonNullable<BlobStore["remove"]>)(name, { signal }),
      ),
    });
  }

  async function startUpload(request: Request, key: string): Promise<Response> {
    const name = keyName(key);
    const body = await readJson(request);
    const hash = files ? parseHash(String(body.hash)) : name;
    const size = body.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw bad("bad_size");
    const contentType = body.contentType;
    if (contentType !== undefined && (typeof contentType !== "string" || contentType === ""))
      throw bad("bad_content_type");
    const grant = await allow({ operation: "put", name, request, size, contentType });
    checkType(grant, contentType);
    // The store's rules (withRules) refuse a claim before a link is signed.
    rulesOf(store)?.checkClaim({
      size,
      ...(contentType === undefined ? {} : { type: contentType }),
      ...(files ? { name } : {}),
    });
    // A name too long for the store's keys is refused before any bytes are sent.
    if (files) await viaStore(async () => files.checkName(name));
    if (!secret || !store.uploadLink)
      throw new StoreError("unsupported", "Direct uploads are not set up", {
        details: { reason: "no_upload_link" },
      });
    const signal = request.signal;
    if (await viaStore(() => store.has(hash, { signal })))
      throw new StoreError("unsupported", "The store holds this blob", {
        details: { reason: "already_stored" },
      });
    const link = await viaStore(() =>
      (store.uploadLink as NonNullable<BlobStore["uploadLink"]>)(hash, {
        size,
        expiresInS,
        signal,
      }),
    );
    const payload = base64url(
      encoder.encode(
        JSON.stringify({
          k: name,
          h: hash,
          s: size,
          c: contentType ?? null,
          e: link.expiresAt.getTime() + GRACE_MS,
        }),
      ),
    );
    const mac = await crypto.subtle.sign("HMAC", await hmacKey(), encoder.encode(payload));
    return json(200, {
      link: {
        url: link.url,
        method: link.method,
        headers: link.headers,
        expiresAt: link.expiresAt.toISOString(),
      },
      token: `${payload}.${base64url(new Uint8Array(mac))}`,
    });
  }

  async function reuse(request: Request, key: string): Promise<Response> {
    const name = keyName(key);
    const body = await readJson(request);
    let hash = name;
    if (files) hash = parseHash(String(body.hash));
    else if (body.hash !== undefined && body.hash !== name) throw bad("bad_body");
    const size = body.size;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw bad("bad_size");
    const contentType = body.contentType;
    if (contentType !== undefined && (typeof contentType !== "string" || contentType === ""))
      throw bad("bad_content_type");
    const grant = await allow({ operation: "put", name, request, size, contentType });
    checkType(grant, contentType);
    if (files) await viaStore(async () => files.checkName(name));
    if (!options.reuseStored)
      throw new StoreError("unsupported", "Reusing stored bytes is not turned on", {
        details: { reason: "no_reuse" },
      });
    const signal = request.signal;
    if (!(await viaStore(() => store.has(hash, { signal })))) throw new Failure(404, "not_found");
    const stat = await viaStore(() => store.stat(hash, { signal }));
    if (stat.size !== size) throw new Failure(404, "not_found");
    // Stored bytes meet this claim's rules (withRules) before a name points at them, as an upload's do.
    const settled = await checkRules(
      hash,
      size,
      {
        ...(contentType === undefined ? {} : { contentType }),
        ...(files ? { name } : {}),
      },
      signal,
    );
    if (!files) return json(200, { hash, size });
    const recordedType = contentType ?? settled;
    const entry = await viaStore(() =>
      files.record(hash, size, {
        name,
        ...(recordedType === undefined ? {} : { contentType: recordedType }),
        signal,
      }),
    );
    return json(201, entry);
  }

  async function referenced(hash: string, signal: AbortSignal): Promise<boolean> {
    if (!files) return false;
    for await (const _ of fileStore.withHash(hash, { signal })) return true;
    return false;
  }

  /** Checks an uploaded blob against the store's rules (withRules) and gives the type they settled on; refused bytes are removed only when no entry points at them and no claim could store them. */
  async function checkRules(
    hash: string,
    size: number,
    claim: Claim,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const rules = rulesOf(store);
    if (!rules) return undefined;
    // Each stream reads the blob from its start, so every check sees all of it.
    const open = (): ReadableStream<Uint8Array> => {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          reader ??= (await store.getStream(hash, { signal })).getReader();
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: (reason) => reader?.cancel(reason),
      });
    };
    const content = { hash, size, head: await viaStore(() => streamHead(open())), open, signal };
    try {
      return await rules.checkContent(content, claim);
    } catch (error) {
      if (!isRefusal(error)) {
        report(error);
        throw error;
      }
      const removable = await (async () =>
        !(await referenced(hash, signal)) && (await rules.refusesBytes(content)))().catch(
        () => false,
      );
      if (removable) await viaStore(async () => store.remove?.(hash)).catch(() => {});
      throw error;
    }
  }

  async function completeUpload(request: Request, key: string): Promise<Response> {
    const name = keyName(key);
    const body = await readJson(request);
    const token = body.token;
    if (typeof token !== "string" || !secret) throw forbidden("bad_token");
    let claims: { k: string; h: string; s: number; c: string | null; e: number };
    try {
      const [payload, mac, extra] = token.split(".");
      if (payload === undefined || mac === undefined || extra !== undefined) throw new Error();
      const ok = await crypto.subtle.verify(
        "HMAC",
        await hmacKey(),
        unbase64url(mac) as Uint8Array<ArrayBuffer>,
        encoder.encode(payload),
      );
      if (!ok) throw new Error();
      claims = JSON.parse(new TextDecoder().decode(unbase64url(payload)));
    } catch {
      throw forbidden("bad_token");
    }
    if (claims.k !== name || !(claims.e > Date.now())) throw forbidden("bad_token");
    const { h: hash, s: size } = claims;
    const contentType = claims.c ?? undefined;
    const grant = await allow({ operation: "put", name, request, size, contentType });
    checkType(grant, contentType);
    const signal = request.signal;
    const stat = await viaStore(() => store.stat(hash, { signal }));
    let corrupt = false;
    try {
      await drain(await store.getStream(hash, { signal }));
    } catch (error) {
      if (!isStoreError(error) || error.kind !== "hash_mismatch") {
        report(error);
        throw error;
      }
      corrupt = true;
    }
    if (corrupt || stat.size !== size) {
      // Only bytes that fail their own hash are removed, and never a blob an entry points at:
      // a valid blob of another size was not sent through this link.
      if (corrupt && !(await referenced(hash, signal)))
        await viaStore(async () => store.remove?.(hash)).catch(() => {});
      throw new Failure(422, "hash_mismatch");
    }
    const settled = await checkRules(
      hash,
      size,
      {
        ...(contentType === undefined ? {} : { contentType }),
        ...(files ? { name } : {}),
      },
      signal,
    );
    if (!files) return json(200, { hash, size });
    const recordedType = contentType ?? settled;
    const entry = await viaStore(() =>
      files.record(hash, size, {
        name,
        ...(recordedType === undefined ? {} : { contentType: recordedType }),
        signal,
      }),
    );
    return json(201, entry);
  }

  const allowed = "GET, HEAD, PUT, POST, DELETE";

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const key = keyOf(url);
    if (method === "OPTIONS") {
      const origin = request.headers.get("origin");
      if (origin === null || !origins.includes(origin))
        throw new Failure(405, "invalid_input", "method_not_allowed", { allow: allowed });
      return new Response(null, { status: 204 });
    }
    if (method !== "GET" && method !== "HEAD") checkOrigin(request, url);
    if (key === "") {
      if (method !== "GET")
        throw new Failure(405, "invalid_input", "method_not_allowed", { allow: allowed });
      return list(request, url);
    }
    switch (method) {
      case "GET":
        return download(request, key, false);
      case "HEAD":
        return download(request, key, true);
      case "PUT":
        return put(request, key);
      case "DELETE":
        return remove(request, key);
      case "POST":
        if (url.searchParams.has("upload")) return startUpload(request, key);
        if (url.searchParams.has("stored")) return reuse(request, key);
        if (url.searchParams.has("complete")) return completeUpload(request, key);
        throw new Failure(405, "invalid_input", "method_not_allowed", { allow: allowed });
      default:
        throw new Failure(405, "invalid_input", "method_not_allowed", { allow: allowed });
    }
  }

  return async (request) => {
    let response: Response;
    try {
      response = await route(request);
    } catch (error) {
      response = fail(error);
    }
    const origin = request.headers.get("origin");
    if (origin !== null && origins.includes(origin)) {
      response.headers.set("access-control-allow-origin", origin);
      response.headers.append("vary", "Origin");
      response.headers.set(
        "access-control-expose-headers",
        "ETag, Content-Range, Content-Length, Content-Disposition",
      );
      if (request.method.toUpperCase() === "OPTIONS") {
        response.headers.set("access-control-allow-methods", allowed);
        response.headers.set(
          "access-control-allow-headers",
          request.headers.get("access-control-request-headers") ?? "content-type",
        );
        response.headers.set("access-control-max-age", "600");
      }
    }
    return response;
  };
}
