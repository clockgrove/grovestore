import { type BlobStore, isStoreError, parseHash, StoreError } from "./blob-store-core.ts";
import { isRefusal, isRuleError, rulesOf } from "./blob-store-rules.ts";
import { detectType, HEAD_BYTES } from "./blob-store-sniff.ts";

export interface UploadHandlerOptions {
  /** How long a link lasts, in seconds: a positive safe integer. Default 900. */
  expiresInS?: number;
}

const DEFAULT_LINK_LIFE_S = 900;

const STATUS: Record<string, number> = {
  invalid_input: 400,
  not_found: 404,
  forbidden: 403,
  unauthenticated: 403,
  unsupported: 501,
  hash_mismatch: 422,
  expired: 503,
  credential_failed: 503,
  unavailable: 503,
};

function reply(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function fail(
  status: number,
  kind: string,
  message: string,
  rule?: string,
  headers?: Record<string, string>,
  extra: Record<string, unknown> = {},
): Response {
  return reply(status, { error: { kind, ...(rule ? { rule } : {}), message }, ...extra }, headers);
}

function failure(e: unknown, extra: Record<string, unknown> = {}): Response {
  if (isRuleError(e)) return fail(422, e.kind, e.message, e.rule, undefined, extra);
  if (isStoreError(e))
    return fail(
      e.kind === "invalid_input" && "blob" in extra ? 422 : (STATUS[e.kind] ?? 500),
      e.kind,
      e.message,
      undefined,
      undefined,
      extra,
    );
  return fail(500, "internal", "internal", undefined, undefined, extra);
}

/** What became of a refused blob: removed, kept because the bytes alone pass the rules, or still stored because removing it failed. */
type BlobOutcome =
  | { blob: "removed" }
  | { blob: "kept" }
  | { blob: "remove_failed"; removeError: { kind: string; message: string } };

const optionalText = (value: unknown): value is string | undefined =>
  value === undefined || (typeof value === "string" && value.length > 0);

/** A Fetch-API handler for direct uploads: POST a claim to get an upload link, POST `uploaded` to confirm the bytes against the rules. The app adds its own authentication around it. */
export function uploadHandler(
  store: BlobStore,
  options: UploadHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const expiresInS = options.expiresInS ?? DEFAULT_LINK_LIFE_S;
  if (!Number.isSafeInteger(expiresInS) || expiresInS < 1)
    throw new StoreError("invalid_input", "expiresInS is a positive integer", {
      details: { operation: "uploadHandler", expiresInS },
    });

  async function link(hash: string, body: Record<string, unknown>): Promise<Response> {
    const { size, type, name } = body;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
      return fail(400, "invalid_input", "size is a non-negative integer");
    if (!optionalText(type) || !optionalText(name))
      return fail(400, "invalid_input", "type and name are non-empty text");
    rulesOf(store)?.checkClaim({
      size,
      ...(type === undefined ? {} : { type }),
      ...(name === undefined ? {} : { name }),
    });
    if (!store.uploadLink)
      return fail(501, "unsupported", "The store has no upload links", undefined);
    const made = await store.uploadLink(hash, { size, expiresInS });
    return reply(200, {
      hash,
      url: made.url,
      method: made.method,
      headers: made.headers,
      expiresAt: made.expiresAt.toISOString(),
      expiresInS: made.expiresInS,
    });
  }

  async function confirm(
    hash: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    const { type, name } = body;
    if (!optionalText(type) || !optionalText(name))
      return fail(400, "invalid_input", "type and name are non-empty text");
    const rules = rulesOf(store);
    // A claim the rules refuse is answered before any byte is read, and the blob is left as it is.
    rules?.checkClaim({
      ...(type === undefined ? {} : { type }),
      ...(name === undefined ? {} : { name }),
    });

    const discard = async (): Promise<BlobOutcome> => {
      if (!store.remove)
        return {
          blob: "remove_failed",
          removeError: { kind: "unsupported", message: "The store cannot remove blobs" },
        };
      try {
        await store.remove(hash);
        return { blob: "removed" };
      } catch (e) {
        return {
          blob: "remove_failed",
          removeError: isStoreError(e)
            ? { kind: e.kind, message: e.message }
            : { kind: "internal", message: "internal" },
        };
      }
    };

    let size = 0;
    const head = new Uint8Array(HEAD_BYTES);
    let headLength = 0;
    try {
      const reader = (await store.getStream(hash, { signal })).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (headLength < HEAD_BYTES) {
          const part = value.subarray(0, HEAD_BYTES - headLength);
          head.set(part, headLength);
          headLength += part.length;
        }
      }
    } catch (e) {
      if (isStoreError(e) && e.kind === "hash_mismatch") return failure(e, await discard());
      return failure(e);
    }
    const first = head.subarray(0, headLength);

    if (!rules) {
      const settled = detectType(first) ?? type;
      return reply(200, { hash, size, ...(settled === undefined ? {} : { type: settled }) });
    }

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
    const content = { hash, size, head: first, open, signal };
    try {
      const settled = await rules.checkContent(content, {
        ...(type === undefined ? {} : { contentType: type }),
        ...(name === undefined ? {} : { name }),
      });
      return reply(200, { hash, size, ...(settled === undefined ? {} : { type: settled }) });
    } catch (e) {
      // A failure to read or check the content leaves the blob, so the report can be sent again.
      if (!isRefusal(e)) return failure(e);
      // The same bytes may be stored by another caller under a claim they pass with, so only bytes no claim could store are removed.
      let removable: boolean;
      try {
        removable = (isRuleError(e) && e.rule === "size") || (await rules.refusesBytes(content));
      } catch {
        return failure(e, { blob: "kept" });
      }
      return failure(e, removable ? await discard() : { blob: "kept" });
    }
  }

  return async (request) => {
    if (request.method !== "POST")
      return fail(405, "invalid_input", "Use POST", undefined, { allow: "POST" });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return fail(400, "invalid_input", "The body is not JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return fail(400, "invalid_input", "The body is not a JSON object");
    const claim = body as Record<string, unknown>;
    let hash: string;
    try {
      if (typeof claim.hash !== "string") throw new Error();
      hash = parseHash(claim.hash);
    } catch {
      return fail(400, "invalid_input", "hash is a sha256 hex string");
    }
    try {
      return claim.uploaded === true
        ? await confirm(hash, claim, request.signal)
        : await link(hash, claim);
    } catch (e) {
      return failure(e);
    }
  };
}
