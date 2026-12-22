import type {
  AdapterContext,
  ByteRange,
  CallOptions,
  StoreAdapter,
  StoreBackend,
} from "./blob-store-core.ts";
import { StoreError, tooLarge } from "./blob-store-core.ts";

const READ_ONLY = { state: "allowed", learnedBy: "adapter" } as const;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

function failure(status: number, url: string): StoreError {
  const details = { status, url };
  if (status === 404 || status === 410) {
    return new StoreError("not_found", "The store has no blob with that hash", { details });
  }
  if (status === 401) {
    return new StoreError(
      "unauthenticated",
      "The store requires credentials this adapter never sends",
      {
        details,
      },
    );
  }
  if (status === 403) {
    return new StoreError("forbidden", "The store refused the read", { details });
  }
  return new StoreError("unavailable", `The store answered ${status}`, { details });
}

/** Reads blobs from `<base>/sha256/<hex>` over HTTPS with no credential; read only. */
export const httpsAdapter: StoreAdapter = {
  scheme: "https",
  open(uri: URL, context: AdapterContext): StoreBackend {
    if (
      uri.username !== "" ||
      uri.password !== "" ||
      uri.href.includes("?") ||
      uri.href.includes("#")
    ) {
      throw new StoreError(
        "invalid_input",
        "An https store URI takes no username, password, query or fragment",
        { details: { uri: `${uri.origin}${uri.pathname}` } },
      );
    }
    let path = uri.pathname;
    while (path.endsWith("/")) path = path.slice(0, -1);
    const base = `${uri.origin}${path}`;

    async function request(
      method: "GET" | "HEAD",
      hash: string,
      options?: CallOptions,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      const url = `${base}/sha256/${hash}`;
      let current = url;
      try {
        for (let hops = 0; ; hops++) {
          const res = await context.fetch(current, {
            method,
            redirect: "manual",
            headers,
            ...(options?.signal ? { signal: options.signal } : {}),
          });
          const location = res.headers.get("location");
          if (!REDIRECTS.has(res.status) || location === null) return res;
          await res.body?.cancel();
          if (hops >= MAX_REDIRECTS) {
            throw new StoreError("unavailable", "The store redirected too many times", {
              details: { status: res.status, url },
            });
          }
          let target: URL;
          try {
            target = new URL(location, current);
          } catch (cause) {
            throw new StoreError("unavailable", "The store redirected to an unparsable URL", {
              details: { status: res.status, url },
              cause,
            });
          }
          if (target.protocol !== "https:") {
            const scheme = target.protocol.slice(0, -1);
            const shown =
              target.origin === "null"
                ? `${target.protocol}//${target.host}${target.pathname}`
                : `${target.origin}${target.pathname}`;
            throw new StoreError(
              "unavailable",
              `The store redirected to a ${scheme} URL; an https store follows only https redirects`,
              { details: { status: res.status, url, location: shown } },
            );
          }
          current = target.href;
        }
      } catch (cause) {
        if (cause instanceof StoreError) throw cause;
        if (options?.signal?.aborted) throw options.signal.reason;
        throw new StoreError("unavailable", "The store could not be reached", {
          details: { status: undefined, url },
          cause,
        });
      }
    }

    async function open(hash: string, options?: CallOptions): Promise<Response> {
      const res = await request("GET", hash, options);
      if (res.status !== 200) {
        await res.body?.cancel();
        throw failure(res.status, `${base}/sha256/${hash}`);
      }
      return res;
    }

    return {
      async describe() {
        return {
          identity: "anonymous",
          auth: "none",
          operations: { get: READ_ONLY, has: READ_ONLY },
        };
      },
      async get(hash, options) {
        const res = await open(hash, options);
        return new Uint8Array(await res.arrayBuffer());
      },
      async getStream(hash, options) {
        const res = await open(hash, options);
        const max = options?.maxBytes;
        const length = res.headers.get("content-length");
        if (max !== undefined && length !== null && /^\d+$/.test(length) && Number(length) > max) {
          await res.body?.cancel();
          throw tooLarge(hash, max);
        }
        return res.body ?? new Blob([]).stream();
      },
      async getRange(hash, range: ByteRange, options) {
        const last = range.length === undefined ? "" : range.offset + range.length - 1;
        const res = await request("GET", hash, options, {
          Range: `bytes=${range.offset}-${last}`,
        });
        if (res.status === 416) {
          await res.body?.cancel();
          return { stream: new Blob([]).stream(), start: range.offset };
        }
        if (res.status === 200) return { stream: res.body ?? new Blob([]).stream(), start: 0 };
        if (res.status !== 206) {
          await res.body?.cancel();
          throw failure(res.status, `${base}/sha256/${hash}`);
        }
        const first = /^bytes (\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1];
        return {
          stream: res.body ?? new Blob([]).stream(),
          start: first === undefined ? range.offset : Number(first),
        };
      },
      async has(hash, options) {
        const res = await request("HEAD", hash, options);
        if (res.status === 200) return true;
        if (res.status === 404 || res.status === 410) return false;
        throw failure(res.status, `${base}/sha256/${hash}`);
      },
      async stat(hash, options) {
        const url = `${base}/sha256/${hash}`;
        const res = await request("HEAD", hash, options);
        if (res.status !== 200) throw failure(res.status, url);
        const length = res.headers.get("content-length");
        if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
          throw new StoreError("unsupported", "The host does not report the blob's size", {
            details: { operation: "stat", url },
          });
        }
        const modified = Date.parse(res.headers.get("last-modified") ?? "");
        return Number.isNaN(modified)
          ? { size: Number(length) }
          : { size: Number(length), modifiedAt: modified };
      },
    };
  },
};
