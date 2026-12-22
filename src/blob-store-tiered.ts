import {
  bestReport,
  firstThatAnswers,
  joinedIdentity,
  mergeAscending,
  sortedUnion,
  streamFromFirst,
  UNKNOWN_REPORT,
  worstReport,
} from "./blob-store-combine.ts";
import {
  type BlobStore,
  type ByteRange,
  type ListOptions,
  type OperationReport,
  type PutStreamOptions,
  type StoreAdapter,
  type StoreBackend,
  type StoreDescription,
  type StoreEntry,
  StoreError,
  type StoreErrorKind,
  type StoreOperation,
} from "./blob-store-core.ts";

/** Which of the two stores of a tiered store holds a blob. */
export type TierChoice = "first" | "second";

/** Options of createTieredAdapter; give exactly one of `maxFirstBytes` and `route`. */
export interface TieredStoreOptions {
  first: BlobStore;
  second: BlobStore;
  /** A blob of at most this many bytes goes to the first store, a larger one to the second. A non-negative safe integer. */
  maxFirstBytes?: number;
  /** Chooses the store for a blob from its hash and size. */
  route?: (blob: { hash: string; size: number }) => TierChoice;
  /** The scheme the adapter opens; default "tiered". The URI path is ignored. */
  scheme?: string;
}

const NOT_FOUND: ReadonlySet<StoreErrorKind> = new Set(["not_found"]);
const OPERATIONS: StoreOperation[] = ["put", "get", "has", "list", "remove", "share", "upload"];

async function describeBoth(
  stores: BlobStore[],
  signal?: AbortSignal,
): Promise<StoreDescription[]> {
  return Promise.all(
    stores.map(async (store) => {
      try {
        return await store.describe({ signal });
      } catch {
        signal?.throwIfAborted();
        return {
          uri: store.uri,
          scheme: "",
          identity: store.uri,
          auth: "none",
          operations: Object.fromEntries(OPERATIONS.map((op) => [op, UNKNOWN_REPORT])),
        } as StoreDescription;
      }
    }),
  );
}

/** An adapter that sends each written blob to one of two stores, by size or by a rule, and reads from either (the first store, then the second). Open it with `openBlobStore("tiered:", { adapters: [adapter] })`. */
export function createTieredAdapter(options: TieredStoreOptions): StoreAdapter {
  const { first, second, maxFirstBytes, route, scheme = "tiered" } = options;
  const hasLimit = maxFirstBytes !== undefined;
  if (hasLimit === (route !== undefined)) {
    throw new StoreError(
      "invalid_input",
      "A tiered store needs exactly one of maxFirstBytes and route",
      {
        details: { option: hasLimit ? "route" : "maxFirstBytes" },
      },
    );
  }
  if (hasLimit && !(Number.isSafeInteger(maxFirstBytes) && maxFirstBytes >= 0)) {
    throw new StoreError("invalid_input", "maxFirstBytes must be a non-negative safe integer", {
      details: { option: "maxFirstBytes" },
    });
  }
  if (route !== undefined && typeof route !== "function") {
    throw new StoreError("invalid_input", "route must be a function", {
      details: { option: "route" },
    });
  }
  const stores = [first, second];

  function choose(hash: string, size: number): BlobStore {
    if (route === undefined) return size <= (maxFirstBytes as number) ? first : second;
    let choice: unknown;
    try {
      choice = route({ hash, size });
    } catch (cause) {
      throw new StoreError("invalid_input", "The route function failed", {
        cause,
        details: { option: "route" },
      });
    }
    if (choice !== "first" && choice !== "second") {
      throw new StoreError("invalid_input", 'route must return "first" or "second"', {
        details: { option: "route" },
      });
    }
    return choice === "first" ? first : second;
  }

  const both = (m: "list" | "listEntries" | "remove" | "getRangeUnverified") =>
    first[m] !== undefined && second[m] !== undefined;

  return {
    scheme,
    async open(): Promise<StoreBackend> {
      const described = await describeBoth(stores);
      const resumesList = described.every((d) => d.operations.list.resumes === true);

      function listing<T>(entries: boolean, key: (item: T) => string) {
        return async function* (listOptions?: ListOptions): AsyncIterable<T> {
          const lists = stores.map(
            (s) =>
              (entries ? s.listEntries?.(listOptions) : s.list?.(listOptions)) as AsyncIterable<T>,
          );
          yield* resumesList ? mergeAscending(lists, key) : sortedUnion(lists, key);
        };
      }

      const backend: StoreBackend = {
        async describe(callOptions) {
          const all = await describeBoth(stores, callOptions?.signal);
          const report = (op: StoreOperation): OperationReport[] =>
            all.map((d) => d.operations[op]);
          const none: OperationReport = { state: "unsupported", learnedBy: "adapter" };
          return {
            identity: joinedIdentity(all),
            auth: (all[0] as StoreDescription).auth,
            operations: {
              get: bestReport(report("get")),
              has: bestReport(report("has")),
              put: worstReport(report("put")),
              list: worstReport(report("list")),
              remove: worstReport(report("remove")),
              share: none,
              upload: none,
            },
          };
        },
        get: (hash, o) =>
          firstThatAnswers(stores, (s) => s.get(hash, { signal: o?.signal }), NOT_FOUND),
        stat: (hash, o) =>
          firstThatAnswers(stores, (s) => s.stat(hash, { signal: o?.signal }), NOT_FOUND),
        async has(hash, o) {
          for (const store of stores) {
            if (await store.has(hash, { signal: o?.signal })) return true;
          }
          return false;
        },
        async put(hash, bytes, o) {
          await choose(hash, bytes.length).put(bytes, { signal: o?.signal, refresh: o?.refresh });
        },
        async putStream(hash, source, o: PutStreamOptions) {
          const { size, signal, refresh } = o;
          await choose(hash, size).putStream(hash, source(), { size, signal, refresh });
        },
        getStream: (hash, o) =>
          streamFromFirst(stores, (s) => s.getStream(hash, { signal: o?.signal }), NOT_FOUND),
        ...(both("getRangeUnverified")
          ? {
              async getRange(hash: string, range: ByteRange, o?: { signal?: AbortSignal }) {
                const stream = await streamFromFirst(
                  stores,
                  (s) =>
                    (s.getRangeUnverified as NonNullable<BlobStore["getRangeUnverified"]>)(
                      hash,
                      range,
                      { signal: o?.signal },
                    ),
                  NOT_FOUND,
                );
                return { stream, start: range.offset };
              },
            }
          : {}),
        ...(both("remove")
          ? {
              async remove(hash: string, o?: { signal?: AbortSignal }) {
                let removed = false;
                for (const store of stores) {
                  const remove = store.remove as NonNullable<BlobStore["remove"]>;
                  if (await remove(hash, { signal: o?.signal })) removed = true;
                }
                return removed;
              },
            }
          : {}),
        ...(both("list") ? { list: listing<string>(false, (hash) => hash) } : {}),
        ...(both("listEntries")
          ? { listEntries: listing<StoreEntry>(true, (entry) => entry.hash) }
          : {}),
        resumesList,
      };
      return backend;
    },
  };
}
