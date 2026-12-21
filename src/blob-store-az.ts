import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import type { IHttpClient } from "@azure/storage-blob";
import type { StoreAdapter, StoreErrorKind } from "./blob-store.ts";
import { collect, StoreError } from "./blob-store.ts";

async function loadSdk() {
  try {
    return await import("@azure/storage-blob");
  } catch (cause) {
    const name = "@azure/storage-blob";
    const version = "12.34.0";
    const install = `npm install --save-exact ${name}@${version}`;
    throw new StoreError("unsupported", `The az store needs ${name}@${version}. Run ${install}`, {
      details: { packages: [{ name, version }], install },
      cause,
    });
  }
}

function parseUri(uri: URL) {
  const account = uri.hostname;
  const path = uri.pathname;
  let end = path.length;
  while (end > 1 && path[end - 1] === "/") end--;
  const [container, ...prefix] = path.slice(1, end).split("/");
  if (
    !/^[a-z0-9]{3,24}$/.test(account) ||
    !container ||
    !/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(container) ||
    container.includes("--") ||
    uri.port ||
    uri.username ||
    uri.password ||
    uri.search ||
    uri.hash
  ) {
    throw new StoreError("invalid_input", "Expected az://account/container[/prefix]");
  }
  try {
    return { account, container, prefix: [...prefix.map(decodeURIComponent), "sha256"].join("/") };
  } catch {
    throw new StoreError("invalid_input", "Invalid az prefix encoding");
  }
}

export function createAzAdapter(httpClient?: IHttpClient): StoreAdapter {
  return {
    scheme: "az",
    async open(uri, context) {
      const { account, container, prefix } = parseUri(uri);
      const sdk = await loadSdk();
      const store = uri.href;
      const accepts: ("keys" | "sas")[] = ["keys", "sas"];
      const answer = await context.credential({ accepts, operations: ["get", "has", "put"] });
      if (!answer) {
        throw new StoreError(
          "unauthenticated",
          `The az store ${store} needs a credential; accepted kinds: keys, sas`,
          {
            details: { store, operation: "open", identity: "anonymous", accepts },
          },
        );
      }
      const invalid = () =>
        new StoreError(
          "credential_failed",
          "An az store accepts keys with accountKey or sas with a token",
          {
            details: {
              store,
              operation: "open",
              identity: answer.identity ?? "anonymous",
              accepts,
            },
          },
        );
      const url = new URL(`https://${account}.blob.core.windows.net/${container}`);
      let credential: InstanceType<
        typeof sdk.StorageSharedKeyCredential | typeof sdk.AnonymousCredential
      >;
      let expiry = "expiresAt" in answer ? answer.expiresAt?.getTime() : undefined;
      if (answer.kind === "keys" && "accountKey" in answer && answer.accountKey) {
        credential = new sdk.StorageSharedKeyCredential(account, answer.accountKey);
      } else if (answer.kind === "sas" && answer.token) {
        url.search = answer.token;
        if (!url.searchParams.get("sig")) throw invalid();
        const se = url.searchParams.get("se");
        if (se !== null) expiry = Math.min(expiry ?? Infinity, Date.parse(se));
        credential = new sdk.AnonymousCredential();
      } else {
        throw invalid();
      }
      if (expiry !== undefined && !Number.isFinite(expiry)) throw invalid();
      const identity = answer.identity ?? (answer.kind === "keys" ? account : "sas");
      const fail = (kind: StoreErrorKind, operation: string, status?: number, code?: string) =>
        new StoreError(kind, `${kind} (${operation} on ${store} as ${identity})`, {
          details: { store, operation, identity, status, code },
        });
      const checkExpiry = (operation: string) => {
        if (expiry !== undefined && expiry <= Date.now()) throw fail("expired", operation);
      };
      checkExpiry("open");
      const client = new sdk.ContainerClient(url.href, credential, { httpClient });
      const blob = (hash: string) => client.getBlockBlobClient(`${prefix}/${hash}`);
      async function run<T>(operation: string, call: () => Promise<T>): Promise<T> {
        checkExpiry(operation);
        try {
          return await call();
        } catch (error) {
          if (error instanceof StoreError) throw error;
          if (!sdk.isRestError(error)) throw fail("unavailable", operation);
          const { statusCode: status, code } = error;
          checkExpiry(operation);
          if (
            code === "ExpiredAuthenticationToken" ||
            (code === "AuthenticationFailed" && /expired|expiry .*current/i.test(error.message))
          )
            throw fail("expired", operation, status, code);
          if (status === 404) throw fail("not_found", operation, status, code);
          if (status === 401 || code === "AuthenticationFailed")
            throw fail("unauthenticated", operation, status, code);
          if (status === 403) throw fail("forbidden", operation, status, code);
          throw fail("unavailable", operation, status, code);
        }
      }
      const getStream = (hash: string) =>
        run("get", async () => {
          const { readableStreamBody } = await blob(hash).download();
          if (!readableStreamBody) throw fail("unavailable", "get");
          return Readable.toWeb(readableStreamBody as Readable, {
            strategy: { highWaterMark: 1 },
          }) as ReadableStream<Uint8Array>;
        });
      return {
        async describe() {
          return {
            identity,
            auth: answer.kind,
            expiresAt: expiry === undefined ? undefined : new Date(expiry),
          };
        },
        has: (hash) => run("has", () => blob(hash).exists()),
        getStream,
        async get(hash) {
          return collect(await getStream(hash));
        },
        putStream: (hash, source) =>
          run("put", async () => {
            const body = Readable.fromWeb(source() as NodeWebStream<Uint8Array>);
            try {
              // The SDK stages private blocks and commits the block list only after clean EOF.
              await blob(hash).uploadStream(body, 4 * 1024 * 1024, 2, {
                conditions: { ifNoneMatch: "*" },
              });
            } catch (error) {
              if (
                sdk.isRestError(error) &&
                ((error.statusCode === 412 && error.code === "ConditionNotMet") ||
                  (error.statusCode === 409 && error.code === "BlobAlreadyExists"))
              )
                return;
              throw error;
            } finally {
              body.destroy();
            }
          }),
      };
    },
  };
}
export const azAdapter = createAzAdapter();
