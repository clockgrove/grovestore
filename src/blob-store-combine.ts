import {
  type BlobStore,
  type ByteRange,
  type LearnedBy,
  type ListOptions,
  type OperationReport,
  type OperationState,
  type StoreAdapter,
  type StoreBackend,
  type StoreDescription,
  StoreError,
  type StoreErrorKind,
  type StoreOperation,
  type StoreEntry,
  type PutStreamOptions,
} from "./blob-store-core.ts";

/** The error kinds after which a combined store tries the next store: it cannot answer, lacks the blob or holds damaged bytes. */
export const PASS_ON_KINDS: ReadonlySet<StoreErrorKind> = new Set([
  "unavailable",
  "not_found",
  "hash_mismatch",
]);

const BEST_FIRST: OperationState[] = ["allowed", "unknown", "denied", "unsupported"];

function decide(reports: OperationReport[], order: OperationState[]): OperationReport {
  let chosen = reports[0] as OperationReport;
  for (const report of reports) {
    if (order.indexOf(report.state) < order.indexOf(chosen.state)) chosen = report;
  }
  const decided: OperationReport = { state: chosen.state, learnedBy: chosen.learnedBy };
  if (reports.every((r) => r.resumes === true)) decided.resumes = true;
  return decided;
}

/** The most capable of the reports (allowed, then unknown, denied, unsupported); it keeps `resumes` only when every report has it. */
export function bestReport(reports: OperationReport[]): OperationReport {
  return decide(reports, BEST_FIRST);
}

/** The least capable of the reports (the reverse order of bestReport); it keeps `resumes` only when every report has it. */
export function worstReport(reports: OperationReport[]): OperationReport {
  return decide(reports, [...BEST_FIRST].reverse());
}

/** What a report says when a store could not describe itself. */
export const UNKNOWN_REPORT: OperationReport = { state: "unknown", learnedBy: "adapter" };

/** The identities of the stores' descriptions joined with " + ". */
export function joinedIdentity(descriptions: StoreDescription[]): string {
  return descriptions.map((d) => d.identity).join(" + ");
}

const kindOf = (error: unknown): StoreErrorKind | undefined =>
  error instanceof StoreError ? error.kind : undefined;

/** The error to throw when every store failed: the not_found one when all said not_found, else the first other error. */
export function combinedFailure(errors: StoreError[]): StoreError {
  return (errors.find((e) => e.kind !== "not_found") ?? errors[0]) as StoreError;
}

function failure(error: unknown, passOn: ReadonlySet<StoreErrorKind>): StoreError {
  const kind = kindOf(error);
  if (kind !== undefined && passOn.has(kind)) return error as StoreError;
  throw error;
}

/** Runs `run` on each store in order and resolves the first answer. A StoreError of a kind in `passOn` moves on to the next store; any other error, an abort reason included, is thrown at once. When every store fails, it throws the not_found error if all said not_found, else the first other error. */
export async function firstThatAnswers<T>(
  stores: BlobStore[],
  run: (store: BlobStore) => Promise<T>,
  passOn: ReadonlySet<StoreErrorKind> = PASS_ON_KINDS,
): Promise<T> {
  const errors: StoreError[] = [];
  for (const store of stores) {
    try {
      return await run(store);
    } catch (error) {
      errors.push(failure(error, passOn));
    }
  }
  throw combinedFailure(errors);
}

/** Like firstThatAnswers for a stream: it also moves on when the opened stream fails with a `passOn` kind before its first chunk, which it reads before it resolves. After the first byte, errors reach the reader unchanged; cancelling the result cancels the underlying stream. */
export function streamFromFirst(
  stores: BlobStore[],
  open: (store: BlobStore) => Promise<ReadableStream<Uint8Array>>,
  passOn: ReadonlySet<StoreErrorKind> = PASS_ON_KINDS,
): Promise<ReadableStream<Uint8Array>> {
  return firstThatAnswers(
    stores,
    async (store) => {
      const reader = (await open(store)).getReader();
      let first: Awaited<ReturnType<typeof reader.read>>;
      try {
        first = await reader.read();
      } catch (error) {
        reader.releaseLock();
        throw error;
      }
      return new ReadableStream<Uint8Array>({
        start(controller) {
          if (first.done) controller.close();
          else controller.enqueue(first.value);
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
    },
    passOn,
  );
}

/** Merges listings that are each in ascending key order into one ascending listing, yielding a key once (the earliest list's item). Use it only when every listing is ascending, that is when each store reports `operations.list.resumes`; for others use sortedUnion. */
export async function* mergeAscending<T>(
  lists: AsyncIterable<T>[],
  key: (item: T) => string,
): AsyncIterable<T> {
  const iterators = lists.map((list) => list[Symbol.asyncIterator]());
  try {
    const heads = await Promise.all(iterators.map((it) => it.next()));
    for (;;) {
      let low: string | undefined;
      let chosen: T | undefined;
      for (const head of heads) {
        if (head.done) continue;
        const k = key(head.value);
        if (low === undefined || k < low) {
          low = k;
          chosen = head.value;
        }
      }
      if (low === undefined) return;
      yield chosen as T;
      for (let i = 0; i < heads.length; i++) {
        const head = heads[i];
        if (head && !head.done && key(head.value) === low) {
          heads[i] = await (iterators[i] as AsyncIterator<T>).next();
        }
      }
    }
  } finally {
    await Promise.all(iterators.map((it) => it.return?.()));
  }
}

/** Collects every listing, drops duplicate keys (the earliest list's item wins) and yields the rest in ascending key order; for listings that may be unordered. */
export async function* sortedUnion<T>(
  lists: AsyncIterable<T>[],
  key: (item: T) => string,
): AsyncIterable<T> {
  const seen = new Map<string, T>();
  for (const list of lists) {
    for await (const item of list) {
      if (!seen.has(key(item))) seen.set(key(item), item);
    }
  }
  for (const k of [...seen.keys()].sort()) yield seen.get(k) as T;
}

/** Options of createFallbackAdapter. */
export interface FallbackStoreOptions {
  /** The stores to read from in order; the first is the main store. At least one. */
  stores: BlobStore[];
  /** "all" (default): a write goes to every store and fails when one fails. "first": it goes to the first store, whose failure fails the call, then to the others, whose failures are ignored. */
  write?: "all" | "first";
  /** List from the next store that answers when the main store's list is unavailable; the entries may then be older than the main store's. Default: the error is thrown. */
  olderList?: boolean;
  /** The scheme the adapter opens; default "fallback". The URI path is ignored. */
  scheme?: string;
}

/** Each store's description; one that cannot describe itself reports every operation unknown. An abort is thrown. */
export async function describeAll(
  stores: BlobStore[],
  signal?: AbortSignal,
): Promise<StoreDescription[]> {
  return Promise.all(
    stores.map(async (store) => {
      try {
        return await store.describe({ signal });
      } catch {
        signal?.throwIfAborted();
        const unknown: StoreDescription = {
          uri: store.uri,
          scheme: "",
          identity: store.uri,
          auth: "none",
          operations: Object.fromEntries(
            (["put", "get", "has", "list", "remove", "share", "upload"] as StoreOperation[]).map(
              (op) => [op, UNKNOWN_REPORT],
            ),
          ) as StoreDescription["operations"],
        };
        return unknown;
      }
    }),
  );
}

/** An adapter that reads from the stores in order, falling over to the next when one is unavailable or lacks the blob or holds damaged bytes. Open it with `openBlobStore("fallback:", { adapters: [adapter] })`. */
export function createFallbackAdapter(options: FallbackStoreOptions): StoreAdapter {
  const { stores, write = "all", olderList = false, scheme = "fallback" } = options;
  if (!Array.isArray(stores) || stores.length === 0) {
    throw new StoreError("invalid_input", "A fallback store needs at least one store");
  }
  const main = stores[0] as BlobStore;
  const rangeStores = stores.filter((s) => s.getRangeUnverified);
  const removers = stores.filter((s) => s.remove);
  const lister = (store: BlobStore, entries: boolean) => (entries ? store.listEntries : store.list);

  async function writeTo(
    signal: AbortSignal | undefined,
    send: (store: BlobStore) => Promise<unknown>,
  ): Promise<void> {
    if (write === "all") {
      for (const store of stores) await send(store);
      return;
    }
    await send(main);
    for (const store of stores.slice(1)) {
      try {
        await send(store);
      } catch {
        if (signal?.aborted) throw signal.reason;
      }
    }
  }

  function listing<T>(entries: boolean) {
    return async function* (listOptions?: ListOptions): AsyncIterable<T> {
      const candidates = olderList ? stores.filter((s) => lister(s, entries)) : [main];
      for (let i = 0; i < candidates.length; i++) {
        const store = candidates[i] as BlobStore;
        const iterable = (entries ? store.listEntries?.(listOptions) : store.list?.(listOptions)) as
          | AsyncIterable<T>
          | undefined;
        if (!iterable) return;
        let yielded = false;
        try {
          for await (const item of iterable) {
            yielded = true;
            yield item;
          }
          return;
        } catch (error) {
          if (yielded || i === candidates.length - 1 || kindOf(error) !== "unavailable")
            throw error;
        }
      }
    };
  }

  return {
    scheme,
    async open(): Promise<StoreBackend> {
      const described = await describeAll(stores);
      const resumes = (d: StoreDescription) => d.operations.list.resumes === true;
      const resumesList = olderList
        ? described.every(resumes)
        : resumes(described[0] as StoreDescription);
      const hasList = lister(main, false) !== undefined;
      const hasEntries = lister(main, true) !== undefined;

      const backend: StoreBackend = {
        async describe(callOptions) {
          const all = await describeAll(stores, callOptions?.signal);
          const first = all[0] as StoreDescription;
          const report = (op: StoreOperation) => all.map((d) => d.operations[op]);
          const none: OperationReport = { state: "unsupported", learnedBy: "adapter" as LearnedBy };
          return {
            identity: joinedIdentity(all),
            auth: first.auth,
            operations: {
              get: bestReport(report("get")),
              has: bestReport(report("has")),
              put:
                write === "all" ? worstReport(report("put")) : bestReport([first.operations.put]),
              list: olderList ? bestReport(report("list")) : bestReport([first.operations.list]),
              remove: worstReport(report("remove")),
              share: none,
              upload: none,
            },
          };
        },
        get: (hash, callOptions) =>
          firstThatAnswers(stores, (s) => s.get(hash, { signal: callOptions?.signal })),
        async has(hash, callOptions) {
          const errors: StoreError[] = [];
          let answered = false;
          for (const store of stores) {
            try {
              if (await store.has(hash, { signal: callOptions?.signal })) return true;
              answered = true;
            } catch (error) {
              errors.push(failure(error, PASS_ON_KINDS));
            }
          }
          // A store that failed may hold the blob, so `false` is only an answer when none failed.
          if (answered && errors.every((e) => e.kind === "not_found")) return false;
          throw combinedFailure(errors);
        },
        async put(_hash, bytes, putOptions) {
          await writeTo(putOptions?.signal, (s) =>
            s.put(bytes, { signal: putOptions?.signal, refresh: putOptions?.refresh }),
          );
        },
        stat: (hash, callOptions) =>
          firstThatAnswers(stores, (s) => s.stat(hash, { signal: callOptions?.signal })),
        async putStream(hash, source, putOptions: PutStreamOptions) {
          const { size, signal, refresh } = putOptions;
          // The body can be read once, so every store reads its own branch of it at the same time.
          let rest = source();
          const branches: ReadableStream<Uint8Array>[] = [];
          for (let i = 1; i < stores.length; i++) {
            const [branch, remainder] = rest.tee();
            branches.push(branch);
            rest = remainder;
          }
          branches.push(rest);
          const results = await Promise.allSettled(
            stores.map(async (store, i) => {
              const branch = branches[i] as ReadableStream<Uint8Array>;
              try {
                await store.putStream(hash, branch, { size, signal, refresh });
              } catch (error) {
                await branch.cancel().catch(() => {});
                throw error;
              }
            }),
          );
          const failed = (write === "all" ? results : results.slice(0, 1)).find(
            (r): r is PromiseRejectedResult => r.status === "rejected",
          );
          if (failed) throw failed.reason;
          if (signal?.aborted) throw signal.reason;
        },
        getStream: (hash, readOptions) =>
          streamFromFirst(stores, (s) => s.getStream(hash, { signal: readOptions?.signal })),
        ...(rangeStores.length === 0
          ? {}
          : {
              async getRange(
                hash: string,
                range: ByteRange,
                callOptions?: { signal?: AbortSignal },
              ) {
                const stream = await streamFromFirst(rangeStores, (s) =>
                  (s.getRangeUnverified as NonNullable<BlobStore["getRangeUnverified"]>)(
                    hash,
                    range,
                    {
                      signal: callOptions?.signal,
                    },
                  ),
                );
                return { stream, start: range.offset };
              },
            }),
        ...(removers.length === 0
          ? {}
          : {
              async remove(hash: string, callOptions?: { signal?: AbortSignal }) {
                let removed = false;
                for (const store of removers) {
                  if (
                    await (store.remove as NonNullable<BlobStore["remove"]>)(hash, {
                      signal: callOptions?.signal,
                    })
                  )
                    removed = true;
                }
                return removed;
              },
            }),
        ...(hasList ? { list: listing<string>(false) } : {}),
        ...(hasEntries ? { listEntries: listing<StoreEntry>(true) } : {}),
        resumesList,
      };
      return backend;
    },
  };
}
