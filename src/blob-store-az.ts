import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import type { IHttpClient } from "@azure/storage-blob";
import type {
  ByteRange,
  RangeRead,
  StoreAdapter,
  StoreErrorKind,
  StreamSource,
} from "./blob-store.ts";
import { collect, drain, StoreError } from "./blob-store.ts";

import { SDK_PACKAGES, type SdkPackage, installCommand } from "./sdk.ts";

const BLOCK_BYTES = 4 * 1024 * 1024;

/**
 * Rejects a failed import of `peer` with how to install it. Each import has its own `.catch`, which tells bundlers that
 * the package is optional.
 */
function missing(peer: SdkPackage) {
  return (cause: unknown): never => {
    const { name, version } = peer;
    const install = installCommand([peer]);
    throw new StoreError("unsupported", `The az store needs ${name}@${version}. Run ${install}`, {
      details: { packages: [{ name, version }], install },
      cause,
    });
  };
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
      const sdk = await import("@azure/storage-blob").catch(missing(SDK_PACKAGES.az.base[0]));
      const store = uri.href;
      const accepts: ("accountKey" | "sas" | "identity")[] = ["accountKey", "sas", "identity"];
      const answer = await context.credential({ accepts, operations: ["get", "has", "put"] });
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
      const url = new URL(`https://${account}.blob.core.windows.net/${container}`);
      const federated = answer.kind === "identity";
      const identity =
        answer.identity ??
        (federated ? "DefaultAzureCredential" : answer.kind === "accountKey" ? account : "sas");
      const fail = (kind: StoreErrorKind, operation: string, status?: number, code?: string) => {
        const hint =
          federated && kind === "expired"
            ? ". Restore the Azure platform identity or sign in again with az login"
            : "";
        return new StoreError(kind, `${kind} (${operation} on ${store} as ${identity})${hint}`, {
          details: { store, operation, identity, status, code },
        });
      };
      let expiry = "expiresAt" in answer ? answer.expiresAt?.getTime() : undefined;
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
          return new sdk.ContainerClient(url.href, credential, { httpClient });
        } catch (error) {
          if (error instanceof StoreError) throw error;
          throw fail(operation === "open" ? "credential_failed" : "expired", operation);
        }
      }
      let client: InstanceType<typeof sdk.ContainerClient>;
      if (federated) {
        client = await identityClient("open");
      } else if (answer.kind === "accountKey" && answer.accountKey) {
        client = new sdk.ContainerClient(
          url.href,
          new sdk.StorageSharedKeyCredential(account, answer.accountKey),
          { httpClient },
        );
      } else if (answer.kind === "sas" && answer.token) {
        url.search = answer.token;
        if (!url.searchParams.get("sig")) throw invalid();
        const se = url.searchParams.get("se");
        if (se !== null) expiry = Math.min(expiry ?? Infinity, Date.parse(se));
        client = new sdk.ContainerClient(url.href, new sdk.AnonymousCredential(), { httpClient });
      } else {
        throw invalid();
      }
      if (expiry !== undefined && !Number.isFinite(expiry)) throw invalid();
      checkExpiry("open");
      const blob = (hash: string) => client.getBlockBlobClient(`${prefix}/${hash}`);
      async function run<T>(operation: string, call: () => Promise<T>): Promise<T> {
        checkExpiry(operation);
        try {
          return await call();
        } catch (error) {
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
      }
      const getStream = (hash: string) =>
        run("get", async () => {
          const { readableStreamBody } = await blob(hash).download();
          if (!readableStreamBody) throw fail("unavailable", "get");
          return Readable.toWeb(readableStreamBody as Readable, {
            strategy: { highWaterMark: 1 },
          }) as ReadableStream<Uint8Array>;
        });
      const getRange = async (hash: string, { offset, length }: ByteRange): Promise<RangeRead> => {
        const read = await run("get", async () => {
          let download: Awaited<ReturnType<ReturnType<typeof blob>["download"]>>;
          try {
            download = await blob(hash).download(offset, length);
          } catch (error) {
            if (sdk.isRestError(error) && error.statusCode === 416) return undefined;
            throw error;
          }
          if (!download.readableStreamBody) throw fail("unavailable", "get");
          const first = /^bytes (\d+)-/.exec(download.contentRange ?? "")?.[1];
          return {
            stream: Readable.toWeb(download.readableStreamBody as Readable, {
              strategy: { highWaterMark: 1 },
            }) as ReadableStream<Uint8Array>,
            start: first === undefined ? 0 : Number(first),
          };
        });
        return read ?? { stream: new Blob([]).stream(), start: offset };
      };
      /** Whether the container holds a blob of this size; false when it cannot tell. */
      const holds = async (hash: string, size: number) => {
        try {
          return (await blob(hash).getProperties()).contentLength === size;
        } catch {
          return false;
        }
      };
      const putStream = (hash: string, source: StreamSource, { size }: { size: number }) =>
        run("put", async () => {
          // Above one block, ask first: a held name is refused only after every block was sent.
          if (size > BLOCK_BYTES && (await holds(hash, size))) return drain(source());
          const body = Readable.fromWeb(source() as NodeWebStream<Uint8Array>);
          try {
            // The SDK stages private blocks and commits the block list only after clean EOF.
            await blob(hash).uploadStream(body, BLOCK_BYTES, 2, {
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
        stat: (hash) =>
          run("stat", async () => {
            const { contentLength, lastModified } = await blob(hash).getProperties();
            if (contentLength === undefined) throw new Error("The store reported no size");
            return { size: contentLength, modifiedAt: lastModified?.getTime() };
          }),
        getStream,
        getRange,
        async get(hash) {
          return collect(await getStream(hash));
        },
        putStream,
        put: federated
          ? async (hash, bytes) => {
              const source = () => new Blob([bytes as Uint8Array<ArrayBuffer>]).stream();
              const size = { size: bytes.byteLength };
              try {
                await putStream(hash, source, size);
              } catch (error) {
                if (!(error instanceof StoreError) || error.kind !== "expired") throw error;
                // Replace the pipeline too: its cached bearer token was rejected before local expiry.
                client = await identityClient("put");
                await putStream(hash, source, size);
              }
            }
          : undefined,
      };
    },
  };
}
export const azAdapter = createAzAdapter();
