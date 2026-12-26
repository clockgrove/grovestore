/**
 * The vercel-blob store: blobs under `<prefix>/sha256/<hash>` in one Vercel Blob store, through the `@vercel/blob` SDK.
 * The SDK makes its own requests with the global fetch and its own retries, so the registry's `fetch` is not used.
 */
import {
  type ByteRange,
  type CallOptions,
  checkRemoveCondition,
  collect,
  drain,
  type RangeRead,
  type RecordStore,
  type RemoveResult,
  type StoreAdapter,
  StoreError,
  type StoreErrorKind,
  type StreamSource,
} from "./blob-store.ts";
import { installCommand, SDK_PACKAGES, type SdkPackage } from "./sdk.ts";

const HASH = /^[0-9a-f]{64}$/;
const ONE_REQUEST_BYTES = 100 * 1024 * 1024;
const PART_BYTES = 8 * 1024 * 1024;
const MAX_PATHNAME = 950;

/** Splits a stream into parts of PART_BYTES, the last one holding the rest; a part is last only once the stream ended. */
async function* parts(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const held: Uint8Array[] = [];
  let heldBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      held.push(value);
      heldBytes += value.byteLength;
      while (heldBytes > PART_BYTES) {
        const buffers: Uint8Array[] = [];
        let need = PART_BYTES;
        while (need > 0) {
          const next = held[0] as Uint8Array;
          if (next.length <= need) {
            buffers.push(next);
            held.shift();
            need -= next.length;
          } else {
            buffers.push(next.subarray(0, need));
            held[0] = next.subarray(need);
            need = 0;
          }
        }
        heldBytes -= PART_BYTES;
        yield { buffers, last: false };
      }
    }
    yield { buffers: held, last: true };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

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
      `A vercel-blob store needs ${name} ${version}; install it with: ${install}`,
      { details: { packages: [{ name, version }], install }, cause },
    );
  };
}

function parseUri(uri: URL) {
  const bad = (message: string) => new StoreError("invalid_input", message);
  const usage =
    "A vercel-blob store takes vercel-blob://<storeId>[/prefix][?access=private|public] without credentials or fragment";
  const storeId = uri.host.replace(/^store_/, "");
  if (
    uri.username ||
    uri.password ||
    uri.port ||
    uri.hash ||
    uri.href.includes("#") ||
    !/^[A-Za-z0-9]+$/.test(storeId)
  ) {
    throw bad(usage);
  }
  for (const key of uri.searchParams.keys()) {
    if (key !== "access") {
      throw bad(`A vercel-blob store URI takes the option access, not ${key}`);
    }
  }
  const access = uri.searchParams.get("access") ?? "private";
  if (access !== "private" && access !== "public") {
    throw bad("The access option of a vercel-blob store is private or public");
  }
  let prefix: string;
  try {
    const path = uri.pathname;
    let start = 0;
    let end = path.length;
    while (start < end && path[start] === "/") start++;
    while (end > start && path[end - 1] === "/") end--;
    prefix = decodeURIComponent(path.slice(start, end));
  } catch {
    throw bad("A vercel-blob store's prefix is not valid percent-encoding");
  }
  if (prefix.includes("//")) throw bad("A vercel-blob store's prefix has no empty segment");
  return {
    storeId,
    access: access as "private" | "public",
    names: prefix ? `${prefix}/sha256/` : "sha256/",
    recordNames: prefix ? `${prefix}/metadata/` : "metadata/",
  };
}

export const vercelBlobAdapter: StoreAdapter = {
  scheme: "vercel-blob",
  async open(uri, context) {
    const { storeId, access, names, recordNames } = parseUri(uri);
    const sdk = await import("@vercel/blob").catch(missing(SDK_PACKAGES["vercel-blob"].base[0]));
    const store = uri.href;
    const accepts: ("bearer" | "identity")[] = ["bearer", "identity"];
    const answer = await context.credential({
      accepts,
      operations: ["put", "get", "has", "list", "remove"],
    });
    if (!answer) {
      throw new StoreError(
        "unauthenticated",
        `The vercel-blob store ${store} needs a credential; accepted kinds: ${accepts.join(", ")}`,
        { details: { store, operation: "open", identity: "anonymous", accepts } },
      );
    }
    const identity =
      answer.identity ?? (answer.kind === "bearer" ? `store_${storeId}` : "vercel-oidc");
    const fail = (
      kind: StoreErrorKind,
      operation: string,
      extra: { status?: number; reason?: string } = {},
    ) =>
      new StoreError(kind, `${kind} (${operation} on ${store} as ${identity})`, {
        details: { store, operation, identity, ...extra },
      });
    let auth: { token: string } | { storeId: string };
    if (answer.kind === "bearer") {
      const ok =
        typeof answer.token === "string" &&
        answer.token.startsWith("vercel_blob_rw_") &&
        answer.token.split("_")[3] === storeId;
      if (!ok) throw fail("credential_failed", "open");
      auth = { token: answer.token };
    } else if (answer.kind === "identity") {
      auth = { storeId };
    } else {
      throw fail("credential_failed", "open");
    }
    const expiry = answer.kind === "bearer" ? answer.expiresAt?.getTime() : undefined;
    const checkExpiry = (operation: string) => {
      if (expiry !== undefined && expiry <= Date.now()) throw fail("expired", operation);
    };
    if (expiry !== undefined && !Number.isFinite(expiry)) throw fail("credential_failed", "open");
    checkExpiry("open");
    /**
     * With no OIDC token, the SDK falls back to `BLOB_READ_WRITE_TOKEN` and takes the store id
     * from it, not from `auth`. Refuse an environment token of another store, so `identity` never
     * reaches a store other than the URI's.
     */
    const checkEnvironmentToken = (operation: string) => {
      if (answer.kind !== "identity") return;
      const env = typeof process === "undefined" ? undefined : process.env?.BLOB_READ_WRITE_TOKEN;
      const token = typeof env === "string" ? env.trim() : "";
      if (token !== "" && token.split("_")[3] !== storeId) {
        throw fail("credential_failed", operation, { reason: "environment_token_store" });
      }
    };
    checkEnvironmentToken("open");

    const pathname = (hash: string) => `${names}${hash}`;
    const failedStatus = (error: unknown) => {
      const status = /Failed to fetch blob: (\d{3})/.exec(
        error instanceof Error ? error.message : "",
      )?.[1];
      return status === undefined ? undefined : Number(status);
    };
    /**
     * The blob host answers a refused token and a forbidden read alike with a bare 403. The API
     * tells them apart: one `head` there fails with `BlobAccessError` only when the token is refused.
     */
    const tokenRefused = (signal: AbortSignal | undefined) =>
      sdk.head(names, { ...auth, abortSignal: signal }).then(
        () => false,
        (error: unknown) => error instanceof sdk.BlobAccessError,
      );
    function mapError(operation: string, signal: AbortSignal | undefined, error: unknown): never {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof StoreError) throw error;
      const message = error instanceof Error ? error.message : "";
      if (error instanceof sdk.BlobNotFoundError) throw fail("not_found", operation);
      if (
        error instanceof sdk.BlobAccessError ||
        error instanceof sdk.BlobStoreNotFoundError ||
        (error instanceof sdk.BlobError &&
          /No blob credentials found|No read-write token found/.test(message))
      )
        throw fail("unauthenticated", operation);
      if (
        error instanceof sdk.BlobStoreSuspendedError ||
        error instanceof sdk.BlobContentTypeNotAllowedError ||
        error instanceof sdk.BlobPathnameMismatchError ||
        (error instanceof sdk.BlobError && message.includes("OIDC is enabled"))
      )
        throw fail("forbidden", operation);
      if (error instanceof sdk.BlobClientTokenExpiredError) throw fail("expired", operation);
      if (error instanceof sdk.BlobFileTooLargeError)
        throw fail("invalid_input", operation, { reason: "too_large" });
      if (error instanceof sdk.BlobError) {
        const status = failedStatus(error);
        if (status !== undefined) {
          if (status === 401) throw fail("unauthenticated", operation, { status });
          if (status === 403) throw fail("forbidden", operation, { status });
          if (status === 404) throw fail("not_found", operation, { status });
          throw fail("unavailable", operation, { status });
        }
      }
      throw fail("unavailable", operation);
    }
    async function run<T>(
      operation: string,
      signal: AbortSignal | undefined,
      call: () => Promise<T>,
    ): Promise<T> {
      signal?.throwIfAborted();
      checkExpiry(operation);
      checkEnvironmentToken(operation);
      try {
        return await call();
      } catch (error) {
        if (failedStatus(error) === 403 && !signal?.aborted && (await tokenRefused(signal))) {
          throw fail("unauthenticated", operation, { status: 403 });
        }
        return mapError(operation, signal, error);
      }
    }
    const isNotFound = (error: unknown) =>
      error instanceof sdk.BlobNotFoundError || failedStatus(error) === 404;
    /** The blob's metadata, or undefined when it is absent. */
    const headOf = async (hash: string, signal?: AbortSignal) => {
      try {
        return await sdk.head(pathname(hash), { ...auth, abortSignal: signal });
      } catch (error) {
        if (isNotFound(error)) return undefined;
        throw error;
      }
    };
    const writeIdentity = (head: { uploadedAt: Date; etag: string }, operation: string) => {
      const modifiedAt = head.uploadedAt.getTime();
      if (!Number.isFinite(modifiedAt) || !head.etag) throw fail("unavailable", operation);
      return { modifiedAt, etag: head.etag };
    };
    /** Hands a body on so that a failure mid-body is the abort's reason, or an unavailable error. */
    const guardBody = (body: ReadableStream<Uint8Array>, signal: AbortSignal | undefined) => {
      const reader = body.getReader();
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) controller.close();
              else controller.enqueue(value);
            } catch {
              throw signal?.aborted ? signal.reason : fail("unavailable", "get");
            }
          },
          cancel: (reason) => reader.cancel(reason),
        },
        { highWaterMark: 0 },
      );
    };
    const getStream = (hash: string, { signal }: CallOptions = {}) =>
      run("get", signal, async () => {
        const result = await sdk.get(pathname(hash), {
          access,
          useCache: false,
          ...auth,
          abortSignal: signal,
        });
        if (!result?.stream) throw fail("not_found", "get");
        return guardBody(result.stream, signal);
      });
    const getRange = async (
      hash: string,
      { offset, length }: ByteRange,
      { signal }: CallOptions = {},
    ): Promise<RangeRead> => {
      const end = length === undefined ? "" : String(offset + length - 1);
      const read = await run("get", signal, async () => {
        let result: Awaited<ReturnType<typeof sdk.get>>;
        try {
          result = await sdk.get(pathname(hash), {
            access,
            useCache: false,
            headers: { range: `bytes=${offset}-${end}` },
            ...auth,
            abortSignal: signal,
          });
        } catch (error) {
          if (failedStatus(error) === 416) return undefined;
          throw error;
        }
        if (!result?.stream) throw fail("not_found", "get");
        const first = /^bytes (\d+)-/.exec(result.headers.get("content-range") ?? "")?.[1];
        return {
          stream: guardBody(result.stream, signal),
          start: first === undefined ? 0 : Number(first),
        };
      });
      return read ?? { stream: new Blob([]).stream(), start: offset };
    };
    async function* entries(signal: AbortSignal | undefined) {
      let cursor: string | undefined;
      do {
        signal?.throwIfAborted();
        const page = await run("list", signal, () =>
          sdk.list({ prefix: names, cursor, limit: 1000, ...auth, abortSignal: signal }),
        );
        for (const item of page.blobs) {
          const hash = item.pathname.slice(names.length);
          if (item.pathname.startsWith(names) && HASH.test(hash)) yield { hash, item };
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor !== undefined);
    }
    const putStream = (
      hash: string,
      source: StreamSource,
      { size, signal, refresh }: { size: number; signal?: AbortSignal; refresh?: boolean },
    ) =>
      run("put", signal, async () => {
        if (!refresh) {
          const held = await headOf(hash, signal);
          if (held && held.size === size) {
            await drain(source());
            return;
          }
        }
        const key = pathname(hash);
        const common = {
          access,
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: "application/octet-stream",
          ...auth,
          abortSignal: signal,
        };
        if (size <= ONE_REQUEST_BYTES) {
          // A source that errors would reach the SDK as a network failure and be retried; stop it at once instead.
          const reader = source().getReader();
          const stop = new AbortController();
          let failure: { error: unknown } | undefined;
          const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) controller.close();
                else controller.enqueue(value);
              } catch (error) {
                failure = { error };
                stop.abort(error);
                throw error;
              }
            },
            // fetch cancels the body when it stops, and throws a failed cancel where nothing can catch it.
            cancel: (reason) => reader.cancel(reason).catch(() => {}),
          });
          try {
            await sdk.put(key, body, {
              ...common,
              abortSignal: AbortSignal.any(signal ? [stop.signal, signal] : [stop.signal]),
            });
          } catch (error) {
            throw failure ? failure.error : error;
          }
          return;
        }
        const upload = await sdk.createMultipartUpload(key, common);
        const done: { etag: string; partNumber: number }[] = [];
        for await (const part of parts(source())) {
          if (part.buffers.length === 0 && done.length > 0) continue;
          done.push(
            await sdk.uploadPart(key, new Blob(part.buffers as Uint8Array<ArrayBuffer>[]), {
              ...common,
              key: upload.key,
              uploadId: upload.uploadId,
              partNumber: done.length + 1,
            }),
          );
        }
        await sdk.completeMultipartUpload(key, done, {
          ...common,
          key: upload.key,
          uploadId: upload.uploadId,
        });
      });
    /**
     * One page of records. The Blob API documents no listing order, and a lookup by name or a sweep
     * over an unordered listing would give a wrong answer, so a key that does not ascend, in a page
     * or from one page to the next, fails. The cursor carries the last key for that check.
     */
    const recordPage = async (
      prefix: string,
      from: { last: string; cursor?: string },
      limit: number,
      signal: AbortSignal | undefined,
    ) => {
      const page = await sdk.list({
        prefix: recordNames + prefix,
        cursor: from.cursor,
        limit,
        ...auth,
        abortSignal: signal,
      });
      let { last } = from;
      const keys: string[] = [];
      for (const { pathname: path } of page.blobs) {
        const key = path.slice(recordNames.length);
        if (!path.startsWith(recordNames + prefix) || key <= last)
          throw fail("unavailable", "list", { reason: "order" });
        keys.push(key);
        last = key;
      }
      if (page.hasMore && !page.cursor) throw fail("unavailable", "list", { reason: "cursor" });
      return { keys, next: page.hasMore ? { last, cursor: page.cursor } : undefined };
    };
    const records: RecordStore = {
      maxKeyLength: MAX_PATHNAME - new TextEncoder().encode(recordNames).length,
      put: (key, bytes, { signal } = {}) =>
        run("put", signal, async () => {
          await sdk.put(recordNames + key, new Blob([bytes as Uint8Array<ArrayBuffer>]), {
            access,
            addRandomSuffix: false,
            allowOverwrite: true,
            contentType: "application/octet-stream",
            ...auth,
            abortSignal: signal,
          });
        }),
      get: (key, { signal } = {}) =>
        run("get", signal, async () => {
          try {
            const result = await sdk.get(recordNames + key, {
              access,
              useCache: false,
              ...auth,
              abortSignal: signal,
            });
            return result?.stream ? await collect(guardBody(result.stream, signal)) : undefined;
          } catch (error) {
            if (isNotFound(error)) return undefined;
            throw error;
          }
        }),
      list: (prefix, { signal, cursor, after, limit } = {}) =>
        run("list", signal, async () => {
          const size = Math.max(1, Math.min(limit ?? 1000, 1000));
          let from: { last: string; cursor?: string } = { last: "" };
          if (cursor !== undefined) {
            const split = cursor.indexOf(" ");
            from = { last: cursor.slice(0, split), cursor: cursor.slice(split + 1) };
          }
          // The API takes no start key: `after` reads from the start and drops the keys up to it.
          const skipTo = cursor === undefined ? after : undefined;
          for (;;) {
            const page = await recordPage(prefix, from, skipTo ? 1000 : size, signal);
            const keys = skipTo ? page.keys.filter((key) => key > skipTo) : page.keys;
            if (!page.next) return { keys };
            if (keys.length > 0 || !skipTo)
              return { keys, cursor: `${page.next.last} ${page.next.cursor}` };
            from = page.next;
          }
        }),
      remove: (key, { signal } = {}) =>
        run("remove", signal, async () => {
          try {
            await sdk.del(recordNames + key, { ...auth, abortSignal: signal });
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }),
    };
    return {
      // A public store's reads go through a cache the SDK cannot skip, so a removed or rewritten
      // record could still be read there, and anyone with a record's URL could read its name.
      ...(access === "private" ? { records } : {}),
      async describe() {
        return {
          identity,
          auth: answer.kind,
          expiresAt: expiry === undefined ? undefined : new Date(expiry),
        };
      },
      has: (hash, { signal } = {}) =>
        run("has", signal, async () => (await headOf(hash, signal)) !== undefined),
      stat: (hash, { signal } = {}) =>
        run("stat", signal, async () => {
          const head = await headOf(hash, signal);
          if (!head) throw fail("not_found", "stat");
          return { size: head.size, modifiedAt: head.uploadedAt.getTime() };
        }),
      async *list({ signal } = {}) {
        for await (const { hash } of entries(signal)) yield hash;
      },
      async *listEntries({ signal } = {}) {
        for await (const { hash, item } of entries(signal)) {
          yield { hash, identity: writeIdentity(item, "list"), size: item.size };
        }
      },
      remove: (hash, { signal } = {}) =>
        run("remove", signal, async () => {
          if (!(await headOf(hash, signal))) return false;
          await sdk.del(pathname(hash), { ...auth, abortSignal: signal });
          return true;
        }),
      writeIdentity: (hash, { signal } = {}) =>
        run("stat", signal, async () => {
          const head = await headOf(hash, signal);
          return head && writeIdentity(head, "stat");
        }),
      removeIf: (hash, condition, { signal } = {}) =>
        run("remove", signal, async (): Promise<RemoveResult> => {
          const head = await headOf(hash, signal);
          if (!head) return { status: "kept", reason: "missing" };
          const identity = writeIdentity(head, "remove");
          const reason = checkRemoveCondition(identity, condition);
          if (reason) return { status: "kept", reason };
          try {
            await sdk.del(pathname(hash), { ...auth, abortSignal: signal, ifMatch: identity.etag });
          } catch (error) {
            if (error instanceof sdk.BlobPreconditionFailedError)
              return { status: "kept", reason: "changed" };
            if (isNotFound(error)) return { status: "kept", reason: "missing" };
            throw error;
          }
          return { status: "removed" };
        }),
      getStream,
      getRange,
      async get(hash, options) {
        return collect(await getStream(hash, options));
      },
      putStream,
    };
  },
};
