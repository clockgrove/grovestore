import { createReadStream, createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { once } from "node:events";
import { cleanup, tempDir } from "./fixture.ts";

interface Held {
  file: string;
  size: number;
  etag: string;
  uploadedAt: string;
}

export interface Refusal {
  status: number;
  code: string;
  /** "api" is a call to the API, "read" a read from the blob host. */
  on?: "api" | "read";
}

const API = "https://vercel.com/api/blob";

/** An in-process Vercel Blob service behind the global fetch, restored when the test ends. */
export async function vercelStub(
  t: TestContext,
  { storeId = "abc123", prefix = "media", access = "private" } = {},
) {
  const dir = await tempDir("vercel");
  const token = `vercel_blob_rw_${storeId}_secretsecretsecret`;
  const blobs = new Map<string, Held>();
  const uploads = new Map<
    string,
    { pathname: string; parts: Map<number, { file: string; size: number; etag: string }> }
  >();
  const knobs = {
    pageSize: 1000,
    unreachable: false,
    /** Fail after reading a whole PUT or multipart part, before committing it. */
    uploadFailures: [] as (500 | 503 | "drop" | "refused")[],
    /** Lists from the last name to the first, which the service is not known to do. */
    reverse: false,
    refuse: [] as Refusal[],
  };
  const stats = {
    writes: 0,
    completed: 0,
    parts: 0,
    received: 0,
    sent: 0,
    deleted: 0,
    pages: 0,
  };
  const requests: { method: string; url: string; action?: string }[] = [];
  let counter = 0;
  const next = () => ++counter;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const apiError = (status: number, code: string, message = `stub ${code}`) =>
    json(status, { error: { code, message } });

  /** Writes the body to a file as it arrives; resolves the file only when the whole body was received. */
  async function receive(body: unknown, signal: AbortSignal | null | undefined) {
    const file = join(dir, `f${next()}`);
    let size = 0;
    const out = createWriteStream(file);
    const failed = new Promise<never>((_, reject) => out.once("error", reject));
    failed.catch(() => {});
    const abort = () => new DOMException("This operation was aborted", "AbortError");
    try {
      let stream: ReadableStream<Uint8Array>;
      if (body instanceof ReadableStream) {
        if (Readable.isDisturbed(body) || body.locked)
          throw new TypeError("Response body object should not be disturbed or locked");
        stream = body;
      } else if (body instanceof Blob) stream = body.stream();
      else if (typeof body === "string") stream = new Blob([body]).stream();
      else stream = new Blob([(body ?? new Uint8Array()) as Uint8Array<ArrayBuffer>]).stream();
      const reader = stream.getReader();
      const onAbort = () => reader.cancel(abort()).catch(() => {});
      signal?.addEventListener("abort", onAbort);
      try {
        for (;;) {
          if (signal?.aborted) throw abort();
          const { done, value } = await reader.read();
          if (signal?.aborted) throw abort();
          if (done) break;
          size += value.byteLength;
          stats.received += value.byteLength;
          if (!out.write(value)) await Promise.race([once(out, "drain"), failed]);
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      out.end();
      await Promise.race([once(out, "finish"), failed]);
    } catch (error) {
      out.destroy();
      await cleanup(file).catch(() => {});
      throw error;
    }
    return { file, size };
  }

  function uploadFailure() {
    switch (knobs.uploadFailures.shift()) {
      case "drop":
        throw new TypeError("fetch failed", { cause: new Error("connection reset") });
      case "refused":
        return apiError(403, "forbidden", "Access denied, please provide a valid token");
      case 500:
        return apiError(500, "internal_server_error");
      case 503:
        return apiError(503, "service_unavailable");
    }
  }

  function commit(pathname: string, file: string, size: number) {
    const held = {
      file,
      size,
      etag: `"e${next()}"`,
      uploadedAt: new Date().toISOString(),
    };
    blobs.set(pathname, held);
    stats.writes++;
    return held;
  }

  const describe = (pathname: string, held: Held) => ({
    url: `https://${storeId}.${access}.blob.vercel-storage.com/${pathname}`,
    downloadUrl: `https://${storeId}.${access}.blob.vercel-storage.com/${pathname}?download=1`,
    pathname,
    size: held.size,
    contentType: "application/octet-stream",
    contentDisposition: "attachment",
    cacheControl: "public, max-age=2592000",
    uploadedAt: held.uploadedAt,
    etag: held.etag,
  });

  function headersOf(init: RequestInit | undefined) {
    return new Headers(init?.headers);
  }

  async function api(url: URL, init: RequestInit, headers: Headers) {
    const { method = "GET" } = init;
    const action = headers.get("x-mpu-action") ?? undefined;
    const pathname = url.searchParams.get("pathname") ?? "";
    const sub = url.pathname.replace(/^\/api\/blob/, "");
    if (method === "PUT" && sub === "/") {
      const { file, size } = await receive(init.body, init.signal);
      const failure = uploadFailure();
      if (failure) return failure;
      return json(200, describe(pathname, commit(pathname, file, size)));
    }
    if (method === "GET" && url.searchParams.has("url")) {
      const name = decodeURIComponent(url.searchParams.get("url") as string);
      const held = blobs.get(name);
      return held ? json(200, describe(name, held)) : apiError(404, "not_found");
    }
    if (method === "GET") {
      stats.pages++;
      const wanted = url.searchParams.get("prefix") ?? "";
      // The cursor names the last blob listed, so blobs deleted between two pages hide no others.
      const cursor = url.searchParams.get("cursor");
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 1000), knobs.pageSize);
      const names = [...blobs.keys()].filter((name) => name.startsWith(wanted)).sort();
      if (knobs.reverse) names.reverse();
      const follows = (name: string) =>
        cursor === null || (knobs.reverse ? name < cursor : name > cursor);
      const rest = names.filter(follows);
      const page = rest.slice(0, limit);
      const hasMore = page.length < rest.length;
      return json(200, {
        blobs: page.map((name) => describe(name, blobs.get(name) as Held)),
        hasMore,
        ...(hasMore ? { cursor: page.at(-1) } : {}),
      });
    }
    if (method === "POST" && sub === "/delete") {
      const { urls } = JSON.parse(String(init.body)) as { urls: string[] };
      const match = headers.get("x-if-match");
      for (const name of urls) {
        const held = blobs.get(name);
        if (match && held && held.etag !== match) return apiError(412, "precondition_failed");
      }
      for (const name of urls) {
        if (blobs.delete(name)) stats.deleted++;
      }
      return json(200, {});
    }
    if (method === "POST" && sub === "/mpu") {
      if (action === "create") {
        const uploadId = `u${next()}`;
        uploads.set(uploadId, { pathname, parts: new Map() });
        return json(200, { uploadId, key: `k-${pathname}` });
      }
      const upload = uploads.get(headers.get("x-mpu-upload-id") ?? "");
      if (!upload) return apiError(404, "not_found");
      if (action === "upload") {
        const { file, size } = await receive(init.body, init.signal);
        const failure = uploadFailure();
        if (failure) return failure;
        const number = Number(headers.get("x-mpu-part-number"));
        const etag = `"p${next()}"`;
        upload.parts.set(number, { file, size, etag });
        stats.parts++;
        return json(200, { etag, partNumber: number });
      }
      if (action === "complete") {
        const listed = JSON.parse(String(init.body)) as { etag: string; partNumber: number }[];
        const file = join(dir, `f${next()}`);
        const out = createWriteStream(file);
        let size = 0;
        for (const { partNumber, etag } of listed) {
          const part = upload.parts.get(partNumber);
          if (!part || part.etag !== etag) {
            out.destroy();
            return apiError(400, "bad_request", "part mismatch");
          }
          for await (const chunk of createReadStream(part.file)) {
            if (!out.write(chunk)) await once(out, "drain");
          }
          size += part.size;
        }
        out.end();
        await once(out, "finish");
        uploads.delete(headers.get("x-mpu-upload-id") ?? "");
        stats.completed++;
        return json(200, describe(upload.pathname, commit(upload.pathname, file, size)));
      }
    }
    return apiError(400, "bad_request");
  }

  function read(url: URL, headers: Headers) {
    const pathname = decodeURIComponent(url.pathname.slice(1));
    const held = blobs.get(pathname);
    if (!held) return new Response(null, { status: 404 });
    const range = /^bytes=(\d+)-(\d*)$/.exec(headers.get("range") ?? "");
    const common = { etag: held.etag, "last-modified": new Date(held.uploadedAt).toUTCString() };
    const body = (start: number, end: number) => {
      const source = Readable.toWeb(createReadStream(held.file, { start, end }));
      const counted = (source as ReadableStream<Uint8Array>).pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            stats.sent += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      );
      return counted;
    };
    if (!range) {
      return new Response(held.size === 0 ? new Blob([]).stream() : body(0, held.size - 1), {
        status: 200,
        headers: { ...common, "content-length": String(held.size) },
      });
    }
    const start = Number(range[1]);
    if (start >= held.size) {
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${held.size}` },
      });
    }
    const end = Math.min(range[2] === "" ? held.size - 1 : Number(range[2]), held.size - 1);
    return new Response(body(start, end), {
      status: 206,
      headers: {
        ...common,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${held.size}`,
      },
    });
  }

  async function stubFetch(
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init.method ?? "GET";
    const headers = headersOf(init);
    const isApi = url.host === "vercel.com";
    requests.push({
      method,
      url: url.href,
      ...(headers.get("x-mpu-action") ? { action: headers.get("x-mpu-action") as string } : {}),
    });
    if (init.signal?.aborted) throw init.signal.reason;
    if (knobs.unreachable) {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      });
    }
    const kind = isApi ? "api" : "read";
    const at = knobs.refuse.findIndex((refusal) => (refusal.on ?? "api") === kind);
    if (at >= 0) {
      const [refusal] = knobs.refuse.splice(at, 1) as [Refusal];
      return isApi
        ? apiError(refusal.status, refusal.code)
        : new Response(null, { status: refusal.status });
    }
    if (headers.get("authorization") !== `Bearer ${token}`) {
      return isApi
        ? apiError(403, "forbidden", "Access denied, please provide a valid token")
        : new Response(null, { status: 403 });
    }
    if (isApi) return api(url, init, headers);
    if (url.host === `${storeId}.${access}.blob.vercel-storage.com` && method === "GET") {
      return read(url, headers);
    }
    return new Response(null, { status: 404 });
  }

  const savedFetch = globalThis.fetch;
  const savedRetries = process.env.VERCEL_BLOB_RETRIES;
  const savedApi = process.env.VERCEL_BLOB_API_URL;
  delete process.env.VERCEL_BLOB_API_URL;
  process.env.VERCEL_BLOB_RETRIES = "0";
  globalThis.fetch = stubFetch as typeof fetch;
  t.after(async () => {
    globalThis.fetch = savedFetch;
    if (savedRetries === undefined) delete process.env.VERCEL_BLOB_RETRIES;
    else process.env.VERCEL_BLOB_RETRIES = savedRetries;
    if (savedApi !== undefined) process.env.VERCEL_BLOB_API_URL = savedApi;
    await cleanup(dir);
  });

  const pathOf = (hash: string) => `${prefix ? `${prefix}/` : ""}sha256/${hash}`;
  return {
    api: API,
    storeId,
    token,
    stats,
    knobs,
    requests,
    pathOf,
    held: () => [...blobs.keys()],
    openUploads: () => uploads.size,
    async place(hash: string, bytes: Uint8Array) {
      const file = join(dir, `f${next()}`);
      await writeFile(file, bytes);
      const previous = stats.writes;
      commit(pathOf(hash), file, bytes.byteLength);
      stats.writes = previous;
    },
  };
}
