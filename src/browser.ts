import { StoreError, STORE_ERROR_KINDS, type StoreErrorKind } from "./blob-store-error.ts";
import { nameParts } from "./blob-store-files-names.ts";
import {
  createSha256,
  DEFAULT_CHUNK_SIZE,
  HASH_WORKER_SOURCE,
  hashBlob,
} from "./browser-sha256.ts";

export { isStoreError, StoreError, STORE_ERROR_KINDS } from "./blob-store-error.ts";
export type { StoreErrorKind } from "./blob-store-error.ts";
export * from "./browser-state.ts";

/** How far a transfer has come in one phase. */
export interface TransferProgress {
  phase: "hash" | "upload" | "download";
  loaded: number;
  total?: number;
}

/** The JSON form of a file entry as `serveStore` answers it. */
export interface RemoteFileEntry {
  id: string;
  name?: string;
  hash: string;
  size: number;
  contentType?: string;
  metadata?: Record<string, string>;
  storedAt: string;
  expiresAt?: string;
  encoding?: "gzip";
  originalHash?: string;
  originalSize?: number;
}

export interface HashOptions {
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
  /** Hash in a worker when the browser has one; default true. */
  worker?: boolean;
  chunkSize?: number;
}

export interface FileClientOptions {
  /** The route `serveStore` sits under, such as "/files"; a relative one resolves against `location.href`. */
  baseUrl: string | URL;
  fetch?: typeof fetch;
  headers?:
    | ConstructorParameters<typeof Headers>[0]
    | (() =>
        | ConstructorParameters<typeof Headers>[0]
        | Promise<ConstructorParameters<typeof Headers>[0]>);
  worker?: boolean;
  chunkSize?: number;
}

export interface UploadOptions {
  name?: string;
  contentType?: string;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
  /** Ask the server to record bytes it already holds instead of receiving them; default true. */
  reuse?: boolean;
}

export interface UploadResult {
  entry: RemoteFileEntry;
  hash: string;
  size: number;
  /** True when the server already held the bytes and none were sent. */
  skipped: boolean;
}

export interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
  /** The hash the bytes must have; default is the answer's ETag. */
  hash?: string;
}

export interface DownloadResult {
  blob: Blob;
  hash: string;
  size: number;
  contentType: string;
}

export interface FileClient {
  hash(file: Blob, options?: Pick<HashOptions, "signal" | "onProgress">): Promise<string>;
  upload(file: Blob, options?: UploadOptions): Promise<UploadResult>;
  download(name: string, options?: DownloadOptions): Promise<DownloadResult>;
  list(options?: {
    prefix?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{ entries: RemoteFileEntry[]; truncated: boolean }>;
  remove(name: string, options?: { signal?: AbortSignal }): Promise<number>;
}

interface WorkerLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  terminate(): void;
  onmessage:
    | ((event: {
        data: { type: string; loaded?: number; hash?: string; message?: string };
      }) => void)
    | null;
  onerror: ((event: { message?: string }) => void) | null;
}

interface XhrLike {
  readonly HEADERS_RECEIVED: number;
  readyState: number;
  onreadystatechange: (() => void) | null;
  status: number;
  responseText: string;
  upload: {
    onprogress:
      | ((event: { loaded: number; total: number; lengthComputable: boolean }) => void)
      | null;
  };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body: Blob): void;
  abort(): void;
}

const globals = globalThis as unknown as {
  Worker?: new (url: string) => WorkerLike;
  XMLHttpRequest?: new () => XhrLike;
  location?: { href: string };
};

function spawnWorker(): { worker: WorkerLike; dispose(): void } | undefined {
  if (!globals.Worker || typeof URL.createObjectURL !== "function") return undefined;
  let url: string | undefined;
  try {
    url = URL.createObjectURL(new Blob([HASH_WORKER_SOURCE], { type: "text/javascript" }));
    const worker = new globals.Worker(url);
    const made = url;
    return {
      worker,
      dispose() {
        worker.terminate();
        URL.revokeObjectURL(made);
      },
    };
  } catch {
    if (url !== undefined) URL.revokeObjectURL(url);
    return undefined;
  }
}

/** Hash a `File` or `Blob` in flat memory, in a worker when the browser has one. */
export async function hashFile(file: Blob, options: HashOptions = {}): Promise<string> {
  const { signal, onProgress, chunkSize = DEFAULT_CHUNK_SIZE } = options;
  signal?.throwIfAborted();
  const report = (loaded: number) => onProgress?.({ phase: "hash", loaded, total: file.size });
  const spawned = options.worker === false ? undefined : spawnWorker();
  async function hashLocally() {
    try {
      return await hashBlob(file, { chunkSize, signal, onProgress: report });
    } catch (error) {
      signal?.throwIfAborted();
      throw new StoreError("unavailable", error instanceof Error ? error.message : String(error), {
        cause: error,
      });
    }
  }
  if (!spawned) return hashLocally();
  const { worker, dispose } = spawned;
  let heard = false;
  return new Promise<string>((resolve, reject) => {
    const finish = (settle: () => void) => {
      signal?.removeEventListener("abort", onAbort);
      dispose();
      settle();
    };
    const onAbort = () => finish(() => reject(signal?.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event) => {
      const msg = event.data;
      heard = true;
      if (msg.type === "progress") report(msg.loaded as number);
      else if (msg.type === "done") finish(() => resolve(msg.hash as string));
      else if (msg.type === "error")
        finish(() => reject(new StoreError("unavailable", msg.message ?? "Hashing failed")));
    };
    worker.onerror = (event) => {
      // Before the worker has spoken, the browser refused to run it (a CSP's `worker-src`,
      // which Firefox reports here rather than throwing from `new Worker`): hash here instead.
      if (!heard) return finish(() => hashLocally().then(resolve, reject));
      finish(() => reject(new StoreError("unavailable", event.message ?? "Hashing failed")));
    };
    worker.postMessage({ type: "file", file, chunkSize });
  });
}

interface StreamHasher {
  update(bytes: Uint8Array): void;
  finish(): Promise<string>;
  dispose(): void;
}

function createStreamHasher(useWorker: boolean): StreamHasher {
  const spawned = useWorker ? spawnWorker() : undefined;
  if (!spawned) {
    const hasher = createSha256();
    return {
      update: (bytes) => hasher.update(bytes),
      finish: async () => hasher.digest(),
      dispose() {},
    };
  }
  const { worker, dispose } = spawned;
  // Chunks wait here until the worker says it runs; if the browser refuses it first (a CSP's
  // `worker-src`, reported as an `error` event in Firefox), they are hashed on this thread.
  let pending: Uint8Array[] | undefined = [];
  let local: ReturnType<typeof createSha256> | undefined;
  let ended = false;
  let settle!: { resolve(hash: string): void; reject(error: unknown): void };
  const result = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject };
  });
  result.catch(() => {});
  const post = (bytes: Uint8Array) => worker.postMessage({ type: "chunk", bytes }, [bytes.buffer]);
  worker.onmessage = (event) => {
    const msg = event.data;
    if (msg.type === "ready") {
      for (const bytes of pending ?? []) post(bytes);
      pending = undefined;
      if (ended) worker.postMessage({ type: "end" });
    } else if (msg.type === "done") settle.resolve(msg.hash as string);
    else if (msg.type === "error")
      settle.reject(new StoreError("unavailable", msg.message ?? "Hashing failed"));
  };
  worker.onerror = (event) => {
    if (pending && !local) {
      dispose();
      local = createSha256();
      for (const bytes of pending) local.update(bytes);
      pending = undefined;
      if (ended) settle.resolve(local.digest());
      return;
    }
    settle.reject(new StoreError("unavailable", event.message ?? "Hashing failed"));
  };
  return {
    update(bytes) {
      if (local) local.update(bytes);
      else if (pending) pending.push(bytes.slice());
      else post(bytes.slice());
    },
    finish() {
      ended = true;
      if (local) settle.resolve(local.digest());
      else if (!pending) worker.postMessage({ type: "end" });
      return result;
    },
    dispose() {
      if (!local) dispose();
    },
  };
}

function kindByStatus(status: number): StoreErrorKind {
  if (status === 404) return "not_found";
  if (status === 401) return "unauthenticated";
  if (status === 403) return "forbidden";
  if (status >= 400 && status < 500) return "invalid_input";
  return "unavailable";
}

function answerError(status: number, text: string): StoreError {
  let body: { kind?: unknown; reason?: unknown } | undefined;
  try {
    const parsed = JSON.parse(text) as { error?: { kind?: unknown; reason?: unknown } };
    if (parsed && typeof parsed.error === "object" && parsed.error !== null) body = parsed.error;
  } catch {}
  if (!body || typeof body.kind !== "string") {
    return new StoreError(kindByStatus(status), `The server answered ${status}`, {
      details: { status },
    });
  }
  const original = body.kind;
  const kind = (STORE_ERROR_KINDS as readonly string[]).includes(original)
    ? (original as StoreErrorKind)
    : "unavailable";
  const reason = typeof body.reason === "string" ? body.reason : undefined;
  return new StoreError(
    kind,
    `The server answered ${status}: ${original}${reason === undefined ? "" : ` (${reason})`}`,
    { details: { status, kind: original, ...(reason === undefined ? {} : { reason }) } },
  );
}

/** Settles with `work`, or rejects with the signal's reason as soon as it aborts. */
function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const encodeName = (name: string) => nameParts(name).map(encodeURIComponent).join("/");

/** A client for the routes `serveStore` answers, with progress, hash checks and typed errors. */
export function createFileClient(options: FileClientOptions): FileClient {
  const useWorker = options.worker !== false;
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const base = new URL(String(options.baseUrl), globals.location?.href).href.replace(/\/+$/, "");
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function headersFor(): Promise<Headers> {
    const given = options.headers;
    return new Headers(typeof given === "function" ? await given() : given);
  }

  async function send(
    url: string,
    init: RequestInit,
    signal?: AbortSignal,
    allowedStatuses: number[] = [],
  ): Promise<Response> {
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = await doFetch(url, { ...init, ...(signal ? { signal } : {}) });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof StoreError) throw error;
      throw new StoreError("unavailable", "The request could not be made", { cause: error });
    }
    if (response.ok || allowedStatuses.includes(response.status)) return response;
    const text = await readBody(() => response.text(), signal).catch(() => "");
    signal?.throwIfAborted();
    throw answerError(response.status, text);
  }

  /** Reads an answer's body: a cancelled read rejects with the signal's reason, a broken one with `unavailable`. */
  async function readBody<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    try {
      return await untilAborted(read(), signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof StoreError) throw error;
      throw new StoreError("unavailable", "The answer could not be read", { cause: error });
    }
  }

  async function json<T>(response: Response, signal?: AbortSignal): Promise<T> {
    const text = await readBody(() => response.text(), signal);
    try {
      return JSON.parse(text) as T;
    } catch (error) {
      throw new StoreError("unavailable", "The server answered with unreadable JSON", {
        cause: error,
      });
    }
  }

  const hash: FileClient["hash"] = (file, opts = {}) =>
    hashFile(file, { ...opts, worker: useWorker, chunkSize });

  function putWithXhr(
    url: string,
    file: Blob,
    headers: Headers,
    signal: AbortSignal | undefined,
    onProgress: ((p: TransferProgress) => void) | undefined,
    Xhr: new () => XhrLike,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const xhr = new Xhr();
      const onAbort = () => xhr.abort();
      const done = () => signal?.removeEventListener("abort", onAbort);
      xhr.open("PUT", url);
      headers.forEach((value, name) => xhr.setRequestHeader(name, value));
      xhr.upload.onprogress = (event) =>
        onProgress?.({
          phase: "upload",
          loaded: event.loaded,
          ...(event.lengthComputable ? { total: event.total } : {}),
        });
      // XHR clears the status before firing error if the response body breaks.
      let headerStatus = 0;
      xhr.onreadystatechange = () => {
        if (xhr.readyState === xhr.HEADERS_RECEIVED) headerStatus = xhr.status;
      };
      const complete = (status: number, text?: string) => {
        done();
        if (status && (status < 200 || status >= 300)) reject(answerError(status, text ?? ""));
        else if (text === undefined)
          reject(new StoreError("unavailable", "The upload could not be sent"));
        else resolve(text);
      };
      xhr.onload = () => complete(xhr.status, xhr.responseText);
      xhr.onerror = () => complete(headerStatus);
      xhr.onabort = () => {
        done();
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      xhr.send(file);
    });
  }

  async function upload(file: Blob, opts: UploadOptions = {}): Promise<UploadResult> {
    const { signal, onProgress } = opts;
    const name = opts.name ?? (file as File).name;
    if (typeof name !== "string" || name === "")
      throw new StoreError("invalid_input", "An upload needs a name");
    const url = `${base}/${encodeName(name)}`;
    const size = file.size;
    const digest = await hash(file, { signal, onProgress });
    const finish = (entry: RemoteFileEntry, skipped: boolean): UploadResult => {
      if (entry.hash !== digest && entry.encoding === undefined)
        throw new StoreError("hash_mismatch", "The server recorded different bytes", {
          details: { expected: digest, actual: entry.hash },
        });
      return { entry, hash: digest, size, skipped };
    };
    let headers = await headersFor();
    const type = opts.contentType || file.type;
    if (type) headers.set("content-type", type);
    const contentType = headers.get("content-type") || undefined;
    if (opts.reuse !== false) {
      headers.set("content-type", "application/json");
      const response = await send(
        `${url}?stored`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            hash: digest,
            size,
            contentType,
          }),
        },
        signal,
        [404, 405, 501],
      );
      if (response.status === 201) {
        const entry = await json<RemoteFileEntry>(response, signal);
        onProgress?.({ phase: "upload", loaded: size, total: size });
        return finish(entry, true);
      }
      // Refresh request credentials while keeping the type checked by the reuse request.
      headers = await headersFor();
      if (contentType) headers.set("content-type", contentType);
      else headers.delete("content-type");
    }
    let text: string;
    if (!options.fetch && globals.XMLHttpRequest) {
      text = await putWithXhr(url, file, headers, signal, onProgress, globals.XMLHttpRequest);
    } else {
      const response = await send(url, { method: "PUT", headers, body: file }, signal);
      text = await readBody(() => response.text(), signal);
      onProgress?.({ phase: "upload", loaded: size, total: size });
    }
    let entry: RemoteFileEntry;
    try {
      entry = JSON.parse(text) as RemoteFileEntry;
    } catch (error) {
      throw new StoreError("unavailable", "The server answered with unreadable JSON", {
        cause: error,
      });
    }
    return finish(entry, false);
  }

  async function download(name: string, opts: DownloadOptions = {}): Promise<DownloadResult> {
    const { signal, onProgress } = opts;
    const response = await send(
      `${base}/${encodeName(name)}`,
      { method: "GET", headers: await headersFor() },
      signal,
    );
    const expected =
      opts.hash ?? response.headers.get("etag")?.replace(/^W\//, "").replace(/"/g, "");
    if (!expected) throw new StoreError("invalid_input", "No hash to check the download against");
    const length = Number(response.headers.get("content-length"));
    const total =
      response.headers.has("content-length") && Number.isFinite(length) ? length : undefined;
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const hasher = createStreamHasher(useWorker);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let loaded = 0;
    try {
      const take = (chunk: Uint8Array<ArrayBuffer>) => {
        hasher.update(chunk);
        chunks.push(chunk);
        loaded += chunk.length;
        onProgress?.({ phase: "download", loaded, ...(total === undefined ? {} : { total }) });
      };
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            signal?.throwIfAborted();
            const { done, value } = await reader.read();
            if (done) break;
            take(value as Uint8Array<ArrayBuffer>);
          }
        } catch (error) {
          await reader.cancel().catch(() => {});
          if (signal?.aborted) throw signal.reason;
          if (error instanceof StoreError) throw error;
          throw new StoreError("unavailable", "The download was interrupted", { cause: error });
        }
      } else {
        take(new Uint8Array(await readBody(() => response.arrayBuffer(), signal)));
      }
      signal?.throwIfAborted();
      // The worker can lag behind the network: a cancel while it catches up still rejects, and
      // `finally` terminates it.
      const actual = await untilAborted(hasher.finish(), signal);
      if (actual !== expected)
        throw new StoreError("hash_mismatch", "The downloaded bytes do not match their hash", {
          details: { expected, actual },
        });
      return {
        blob: new Blob(chunks, { type: contentType }),
        hash: actual,
        size: loaded,
        contentType,
      };
    } finally {
      hasher.dispose();
    }
  }

  return {
    hash,
    upload,
    download,
    async list(opts = {}) {
      const query = new URLSearchParams();
      if (opts.prefix !== undefined) query.set("prefix", opts.prefix);
      if (opts.limit !== undefined) query.set("limit", String(opts.limit));
      const response = await send(
        `${base}/?${query}`,
        { method: "GET", headers: await headersFor() },
        opts.signal,
      );
      return json<{ entries: RemoteFileEntry[]; truncated: boolean }>(response, opts.signal);
    },
    async remove(name, opts = {}) {
      const response = await send(
        `${base}/${encodeName(name)}`,
        { method: "DELETE", headers: await headersFor() },
        opts.signal,
      );
      return (await json<{ removed: number }>(response, opts.signal)).removed;
    },
  };
}
