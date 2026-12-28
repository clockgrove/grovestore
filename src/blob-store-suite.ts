import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentDispositionFor, hasLocalFiles } from "./blob-store-core.ts";
import { sha256Hex as sha256 } from "./sha256.ts";
import {
  type BlobStore,
  type ByteRange,
  type CredentialSource,
  isStoreError,
  STORE_ERROR_KINDS,
  STORE_OPERATIONS,
  type StoreAdapter,
  type StoreBackend,
  StoreError,
  type StoreErrorKind,
  type StoreOperation,
  StoreRegistry,
} from "./blob-store-core.ts";

export interface FaultCall {
  operation: StoreOperation | "open" | "describe";
  hash?: string;
}

/** Wraps an adapter so `inject` can make any open or backend call fail with a chosen StoreError kind. */
export function withStoreFaults(
  adapter: StoreAdapter,
  inject: (call: FaultCall) => StoreErrorKind | undefined,
): StoreAdapter {
  const fault = (call: FaultCall): StoreError | undefined => {
    const kind = inject(call);
    if (kind === undefined) return undefined;
    return new StoreError(kind, `Injected ${kind} fault on ${call.operation}`, {
      details: { injected: true, operation: call.operation },
    });
  };
  const check = (call: FaultCall): void => {
    const error = fault(call);
    if (error) throw error;
  };

  return {
    scheme: adapter.scheme,
    async open(uri, context) {
      check({ operation: "open" });
      const backend = await adapter.open(uri, context);
      const wrapped: StoreBackend = {
        ...(backend.shareMaxExpiresInS === undefined
          ? {}
          : { shareMaxExpiresInS: backend.shareMaxExpiresInS }),
        ...(backend.uploadMaxExpiresInS === undefined
          ? {}
          : { uploadMaxExpiresInS: backend.uploadMaxExpiresInS }),
        ...(backend.records === undefined ? {} : { records: backend.records }),
        ...(backend.resumesList === undefined ? {} : { resumesList: backend.resumesList }),
        ...(backend.shareResponseHeaders === undefined
          ? {}
          : { shareResponseHeaders: backend.shareResponseHeaders }),
        async describe(options) {
          check({ operation: "describe" });
          return backend.describe(options);
        },
        async get(hash, options) {
          const error = fault({ operation: "get", hash });
          if (error?.kind === "hash_mismatch") return corrupted(backend, hash);
          if (error) throw error;
          return backend.get(hash, options);
        },
        async has(hash, options) {
          check({ operation: "has", hash });
          return backend.has(hash, options);
        },
      };
      const {
        put,
        putStream,
        getStream,
        getRange,
        stat,
        writeIdentity,
        list,
        listEntries,
        remove,
        removeIf,
        share,
        uploadLink,
      } = backend;
      if (writeIdentity) {
        wrapped.writeIdentity = async (hash, options) => {
          check({ operation: "has", hash });
          return writeIdentity.call(backend, hash, options);
        };
      }
      if (stat) {
        wrapped.stat = async (hash, options) => {
          check({ operation: "has", hash });
          return stat.call(backend, hash, options);
        };
      }
      if (putStream) {
        wrapped.putStream = async (hash, source, options) => {
          check({ operation: "put", hash });
          return putStream.call(backend, hash, source, options);
        };
      }
      if (getStream) {
        wrapped.getStream = async (hash, options) => {
          const error = fault({ operation: "get", hash });
          if (error?.kind === "hash_mismatch") {
            return new ReadableStream<Uint8Array>({
              async start(controller) {
                const altered = await corrupted(backend, hash);
                if (altered.length > 0) controller.enqueue(altered);
                controller.close();
              },
            });
          }
          if (error) throw error;
          return getStream.call(backend, hash, options);
        };
      }
      if (getRange) {
        wrapped.getRange = async (hash, range, options) => {
          check({ operation: "get", hash });
          return getRange.call(backend, hash, range, options);
        };
      }
      if (put) {
        wrapped.put = async (hash, bytes, options) => {
          check({ operation: "put", hash });
          return put.call(backend, hash, bytes, options);
        };
      }
      if (list) {
        wrapped.list = async function* (options) {
          check({ operation: "list" });
          yield* list.call(backend, options);
        };
      }
      if (listEntries) {
        wrapped.listEntries = async function* (options) {
          check({ operation: "list" });
          yield* listEntries.call(backend, options);
        };
      }
      if (removeIf) {
        wrapped.removeIf = async (hash, condition, options) => {
          check({ operation: "remove", hash });
          return removeIf.call(backend, hash, condition, options);
        };
      }
      if (remove) {
        wrapped.remove = async (hash, options) => {
          check({ operation: "remove", hash });
          return remove.call(backend, hash, options);
        };
      }
      if (share) {
        wrapped.share = async (hash, options) => {
          check({ operation: "share", hash });
          return share.call(backend, hash, options);
        };
      }
      if (uploadLink) {
        wrapped.uploadLink = async (hash, options) => {
          check({ operation: "upload", hash });
          return uploadLink.call(backend, hash, options);
        };
      }
      return wrapped;
    },
  };
}

async function corrupted(backend: StoreBackend, hash: string): Promise<Uint8Array> {
  let real: Uint8Array;
  try {
    real = await backend.get(hash);
  } catch {
    return new Uint8Array([0xff, 0x00]);
  }
  if (real.length === 0) return new Uint8Array([0]);
  const altered = new Uint8Array(real);
  altered[0] = (altered[0] ?? 0) ^ 0xff;
  return altered;
}

export interface StoreSuiteOptions {
  adapter: StoreAdapter;
  uri: string;
  /** Writes raw bytes under a hash, bypassing the store: needed for read-only stores and to plant wrong bytes or rewrite a blob. */
  place?: (hash: string, bytes: Uint8Array) => Promise<void>;
  credentialSources?: CredentialSource[];
  /** Reads the https adapter's requests and any shared or upload link the suite follows. */
  fetch?: typeof fetch;
}

export interface StoreSuiteCheck {
  name: string;
  status: "passed" | "failed" | "skipped";
  error?: string;
}

export interface StoreSuiteReport {
  passed: boolean;
  checks: StoreSuiteCheck[];
  skipped: string[];
}

class Skip extends Error {}

function dataFor(name: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let offset = 0, counter = 0; offset < length; counter++) {
    const block = createHash("sha256").update(`${name}:${counter}`).digest();
    out.set(block.subarray(0, Math.min(block.length, length - offset)), offset);
    offset += block.length;
  }
  return out;
}

const streamOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** Sends `bytes` in pieces, then runs `before` once most of them are sent and the last is still to come. */
function pausedStream(bytes: Uint8Array, before: () => Promise<void>): ReadableStream<Uint8Array> {
  const piece = 64 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset + piece >= bytes.length) {
        await before();
        controller.enqueue(bytes.subarray(offset));
        controller.close();
        return;
      }
      controller.enqueue(bytes.subarray(offset, offset + piece));
      offset += piece;
    },
  });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** More than one page of any listing API in common use, which return at most 1,000 names. */
const LISTED = 1001;

const same = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

async function inParallel<T>(items: T[], run: (item: T) => Promise<unknown>): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (const item of queue) await run(item);
    }),
  );
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function rejectsWith(kind: StoreErrorKind, what: string, run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    assert(error instanceof StoreError, `${what} rejected with a non-StoreError: ${error}`);
    assert(error.kind === kind, `${what} rejected with ${error.kind}, expected ${kind}`);
    return;
  }
  throw new Error(`${what} did not reject, expected ${kind}`);
}

/** What a call that was aborted with `reason` must reject with: that very value, not a StoreError. */
async function rejectsWithReason(reason: unknown, what: string, run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    assert(error === reason, `${what} rejected with ${String(error)}, not the abort reason`);
    assert(!isStoreError(error), `${what} rejected with a StoreError`);
    return;
  }
  throw new Error(`${what} did not reject after the abort`);
}

const within = async <T>(ms: number, what: string, work: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const CANCEL_BOUND_MS = 2000;

const AUTHS = [
  "none",
  "local",
  "bearer",
  "basic",
  "key",
  "accountKey",
  "serviceAccount",
  "sas",
  "profile",
  "identity",
];
const STATES = ["allowed", "denied", "unsupported", "unknown"];
const LEARNED = ["adapter", "probe", "credential"];

/** Runs the conformance checks against one adapter and reports each; it needs no test framework. */
export async function runStoreSuite(options: StoreSuiteOptions): Promise<StoreSuiteReport> {
  const { adapter, uri, place } = options;

  const openWith = (target: StoreAdapter): Promise<BlobStore> => {
    const registry = new StoreRegistry({
      builtIns: false,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    registry.registerAdapter(target);
    for (const source of options.credentialSources ?? []) {
      registry.registerCredentialSource(source);
    }
    return registry.open(uri);
  };
  const open = () => openWith(adapter);

  const putSupported = async (store: BlobStore): Promise<boolean> =>
    (await store.describe()).operations.put.state !== "unsupported";

  // What the suite wrote, to remove at the end.
  const written = new Set<string>();

  /** Makes the bytes readable under their hash: through put when the store takes writes, else through place. */
  async function seed(store: BlobStore, bytes: Uint8Array): Promise<string> {
    const hash = sha256(bytes);
    written.add(hash);
    if (await putSupported(store)) {
      assert((await store.put(bytes)) === hash, "put returned a hash other than the sha256 hex");
    } else if (place) {
      await place(hash, bytes);
    } else {
      throw new Skip("the store takes no put and no place was given");
    }
    return hash;
  }

  async function observe(store: BlobStore, hash: string) {
    assert(store.listEntries, "removeIf needs listEntries to observe the write");
    for await (const entry of store.listEntries()) {
      if (entry.hash !== hash) continue;
      assert(Number.isFinite(entry.identity.modifiedAt), "missing or invalid modification time");
      return entry.identity;
    }
    throw new Error(`listEntries misses ${hash}`);
  }

  /** Removes what the suite wrote, as far as the store can; its own checks already judged remove. */
  async function clear(): Promise<void> {
    try {
      const store = await open();
      const { remove, removeIf } = store;
      if (remove) await inParallel([...written], (hash) => remove(hash));
      else if (removeIf) {
        await inParallel([...written], (hash) =>
          removeIf(hash, { notWrittenAfter: Number.MAX_VALUE }),
        );
      }
    } catch {
      // The report says what works; leftover blobs do not change it.
    }
  }

  const checks: [string, () => Promise<void>][] = [
    [
      "describe",
      async () => {
        const store = await open();
        const description = await store.describe();
        assert(
          typeof description.identity === "string" && description.identity !== "",
          "identity is not a non-empty string",
        );
        assert(AUTHS.includes(description.auth), `auth ${description.auth} is not a known kind`);
        for (const op of STORE_OPERATIONS) {
          const report = description.operations[op];
          assert(report !== undefined, `operation ${op} is missing`);
          assert(STATES.includes(report.state), `${op} state ${report.state} is invalid`);
          assert(LEARNED.includes(report.learnedBy), `${op} learnedBy ${report.learnedBy} invalid`);
        }
        const max = description.operations.share.maxExpiresInS;
        if (max !== undefined) {
          assert(
            Number.isSafeInteger(max) && max > 0,
            `share maxExpiresInS ${max} is not a positive integer`,
          );
        }
        const uploadMax = description.operations.upload.maxExpiresInS;
        if (uploadMax !== undefined) {
          assert(
            Number.isSafeInteger(uploadMax) && uploadMax > 0,
            `upload maxExpiresInS ${uploadMax} is not a positive integer`,
          );
        }
        for (const op of ["list", "remove", "share", "upload"] as const) {
          const offered =
            typeof store[op === "upload" ? "uploadLink" : op] === "function" ||
            (op === "list" && !!store.listEntries) ||
            (op === "remove" && !!store.removeIf);
          const state = description.operations[op].state;
          assert(offered || state === "unsupported", `${op} is absent but reported ${state}`);
          assert(!offered || state !== "unsupported", `${op} is offered but reported unsupported`);
        }
      },
    ],
    [
      "absent",
      async () => {
        const store = await open();
        const hash = sha256(dataFor("absent", 32));
        assert((await store.has(hash)) === false, "has reported an absent hash as present");
        await rejectsWith("not_found", "get of an absent hash", () => store.get(hash));
      },
    ],
    [
      "round trip",
      async () => {
        const store = await open();
        const sizes = [0, 1, 1024 * 1024];
        for (const size of sizes) {
          const bytes = dataFor(`round trip ${size}`, size);
          const hash = await seed(store, bytes);
          assert(hash === sha256(bytes), `seeded hash differs for ${size} bytes`);
          assert((await store.has(hash)) === true, `has is false after seeding ${size} bytes`);
          const read = await store.get(hash);
          assert(same(read, bytes), `get returned different bytes for ${size} bytes`);
          if (await putSupported(store)) {
            assert((await store.put(bytes)) === hash, `put is not idempotent for ${size} bytes`);
            assert(same(await store.get(hash), bytes), `bytes changed after a repeated put`);
          }
        }
      },
    ],
    [
      "stat",
      async () => {
        const store = await open();
        const lengths = [0, 1, 20];
        const sizes = new Map<string, number>();
        for (const length of lengths) {
          sizes.set(await seed(store, dataFor(`round trip ${length}`, length)), length);
        }
        for (const [hash, length] of sizes) {
          const found = await store.stat(hash);
          assert(found.size === length, `stat reported ${found.size} bytes, expected ${length}`);
          assert(
            found.modifiedAt === undefined || Number.isFinite(found.modifiedAt),
            "stat modifiedAt is not a finite number",
          );
        }
        const absent = sha256(dataFor("absent", 32));
        await rejectsWith("not_found", "stat of an absent hash", () => store.stat(absent));
        if (store.listEntries) {
          const seen = new Set<string>();
          for await (const entry of store.listEntries()) {
            const length = sizes.get(entry.hash);
            if (length === undefined) continue;
            seen.add(entry.hash);
            assert(
              entry.size === undefined || entry.size === length,
              `listEntries reported ${entry.size} bytes, expected ${length}`,
            );
          }
          assert(seen.size === sizes.size, "listEntries misses a blob the stat check stored");
        }
      },
    ],
    [
      "invalid hash",
      async () => {
        const store = await open();
        await rejectsWith("invalid_input", "get of ABC", () => store.get("ABC"));
        await rejectsWith("invalid_input", "has of ABC", () => store.has("ABC"));
      },
    ],
    [
      "put unsupported",
      async () => {
        const store = await open();
        if (await putSupported(store)) throw new Skip("the store accepts put");
        await rejectsWith("unsupported", "put", () => store.put(dataFor("put unsupported", 8)));
        await rejectsWith("unsupported", "put of a stream", () =>
          store.put(streamOf(dataFor("put unsupported", 8))),
        );
      },
    ],
    [
      "wrong bytes",
      async () => {
        if (!place) throw new Skip("no place was given");
        const store = await open();
        const hash = sha256(dataFor("wrong bytes A", 16));
        written.add(hash);
        await place(hash, dataFor("wrong bytes B", 16));
        await rejectsWith("hash_mismatch", "get of planted wrong bytes", () => store.get(hash));
      },
    ],
    [
      "list",
      async () => {
        const store = await open();
        if (!store.list && !store.listEntries) throw new Skip("the store offers no list");
        const hashes = [
          await seed(store, dataFor("list 1", 20)),
          await seed(store, dataFor("list 2", 21)),
        ];
        if (store.listEntries) {
          for (const hash of hashes) await observe(store, hash);
        }
        if (store.list) {
          const listed: string[] = [];
          for await (const hash of store.list()) listed.push(hash);
          for (const hash of hashes) assert(listed.includes(hash), `list misses ${hash}`);
          for (const hash of listed) {
            assert(/^[0-9a-f]{64}$/.test(hash), `list yielded ${hash}, not 64 lowercase hex`);
          }
        }
      },
    ],
    [
      "long list",
      async () => {
        const store = await open();
        if (!store.list && !store.listEntries) throw new Skip("the store offers no list");
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        const blobs = Array.from({ length: LISTED }, (_, i) => dataFor(`long list ${i}`, 16));
        const hashes = blobs.map(sha256);
        for (const hash of hashes) written.add(hash);
        await inParallel(blobs, (bytes) => store.put(bytes));
        const { list, listEntries } = store;
        if (list) {
          const seen = new Set<string>();
          for await (const hash of list()) seen.add(hash);
          const missed = hashes.filter((hash) => !seen.has(hash)).length;
          assert(missed === 0, `list misses ${missed} of ${LISTED} blobs`);
        }
        if (listEntries) {
          const seen = new Set<string>();
          for await (const { hash } of listEntries()) seen.add(hash);
          const missed = hashes.filter((hash) => !seen.has(hash)).length;
          assert(missed === 0, `listEntries misses ${missed} of ${LISTED} blobs`);
        }
      },
    ],
    [
      "resume list",
      async () => {
        const store = await open();
        if (!store.list && !store.listEntries) throw new Skip("the store offers no list");
        if ((await store.describe()).operations.list.resumes !== true) {
          throw new Skip("the store does not resume listings");
        }
        const seeded = [
          await seed(store, dataFor("resume list 1", 20)),
          await seed(store, dataFor("resume list 2", 21)),
          await seed(store, dataFor("resume list 3", 22)),
        ].sort();
        const after = seeded[1] as string;
        const listings: [string, (after?: string) => AsyncIterable<string>][] = [];
        const { list, listEntries } = store;
        if (list)
          listings.push(["list", (from) => list(from === undefined ? {} : { after: from })]);
        if (listEntries) {
          listings.push([
            "listEntries",
            async function* (from) {
              for await (const entry of listEntries(from === undefined ? {} : { after: from })) {
                yield entry.hash;
              }
            },
          ]);
        }
        for (const [name, run] of listings) {
          const collect = async (from?: string) => {
            const hashes: string[] = [];
            for await (const hash of run(from)) hashes.push(hash);
            return hashes;
          };
          const full = await collect();
          for (let i = 1; i < full.length; i++) {
            assert(
              (full[i - 1] as string) < (full[i] as string),
              `${name} is not in strictly ascending order`,
            );
          }
          const expected = full.filter((hash) => hash > after);
          const resumed = await collect(after);
          assert(
            resumed.length === expected.length && resumed.every((hash, i) => hash === expected[i]),
            `${name} after ${after} yielded ${resumed.length} hashes, expected ${expected.length} in the same order`,
          );
          const highest = full[full.length - 1] as string;
          const past = await collect(highest);
          assert(past.length === 0, `${name} after the highest hash yielded ${past.length} hashes`);
          await rejectsWith("invalid_input", `${name} after not-a-hash`, () =>
            collect("not-a-hash"),
          );
        }
      },
    ],
    [
      "remove",
      async () => {
        const store = await open();
        if (!store.remove && !store.removeIf) throw new Skip("the store offers no remove");
        if (store.remove) {
          const hash = await seed(store, dataFor("remove", 24));
          assert((await store.remove(hash)) === true, "remove of a present blob was not true");
          assert((await store.has(hash)) === false, "has is true after remove");
          assert((await store.remove(hash)) === false, "second remove was not false");
        }
        if (!store.removeIf) return;
        const bytes = dataFor("guarded remove", 24);
        const target = await seed(store, bytes);
        let identity = store.listEntries ? await observe(store, target) : undefined;
        const early = await store.removeIf(target, {
          notWrittenAfter: identity ? identity.modifiedAt - 1 : -Number.MAX_VALUE,
        });
        assert(early.status === "kept" && early.reason === "newer", "removeIf ignored the cutoff");
        if (identity) {
          // S3 reports whole seconds and a duplicate put can leave the object untouched.
          await pause(1100);
          if (place) {
            await place(target, bytes);
          } else {
            await store.removeIf(target, { notWrittenAfter: Number.MAX_VALUE });
            await seed(store, bytes);
          }
          const stale = await store.removeIf(target, { unchangedSince: identity });
          assert(
            stale.status === "kept" && stale.reason === "changed",
            "removeIf missed a rewrite",
          );
          assert(same(await store.get(target), bytes), "rewritten bytes did not survive removeIf");
          identity = await observe(store, target);
        }
        const result = await store.removeIf(
          target,
          identity ? { unchangedSince: identity } : { notWrittenAfter: Number.MAX_VALUE },
        );
        assert(result.status === "removed", "removeIf kept the unchanged blob");
        assert(!(await store.has(target)), "has is true after removeIf");
      },
    ],
    [
      "share",
      async () => {
        const store = await open();
        if (!store.share) throw new Skip("the store offers no share");
        const share = store.share.bind(store);
        const bytes = dataFor("share", 48);
        const hash = await seed(store, bytes);
        const before = Date.now();
        const link = await share(hash, { expiresInS: 60 });
        const protocol = new URL(link.url).protocol;
        assert(protocol === "http:" || protocol === "https:", `link ${link.url} is not http(s)`);
        assert(
          Number.isInteger(link.expiresInS) && link.expiresInS >= 1 && link.expiresInS <= 60,
          `link expiresInS ${link.expiresInS} is not an integer in 1..60`,
        );
        assert(link.expiresAt instanceof Date, "link expiresAt is not a Date");
        assert(link.expiresAt.getTime() > Date.now(), "link expiresAt is not in the future");
        assert(
          link.expiresAt.getTime() <= before + 60_000 + 5_000,
          "link expiresAt is later than 60 seconds ahead",
        );
        if (link.expiresInS < 60) {
          assert(
            link.limitedBy === "credential",
            "a shorter link does not say limitedBy credential",
          );
        } else {
          assert(
            link.limitedBy === undefined,
            `a full-length link says limitedBy ${link.limitedBy}`,
          );
        }
        const response = await (options.fetch ?? fetch)(link.url);
        assert(response.ok, `reading the link gave status ${response.status}`);
        assert(
          same(new Uint8Array(await response.arrayBuffer()), bytes),
          "the link served different bytes",
        );
        await rejectsWith("not_found", "share of an absent blob", () =>
          share(sha256(dataFor("share absent", 8)), {
            expiresInS: 60,
          }),
        );
        await rejectsWith("invalid_input", "share with expiresInS 0", () =>
          share(hash, { expiresInS: 0 }),
        );
        await rejectsWith("invalid_input", "share with an unknown option", () =>
          share(hash, { expiresInS: 60, bogus: true } as never),
        );
        await rejectsWith("invalid_input", "share with disposition download", () =>
          share(hash, { expiresInS: 60, disposition: "download" } as never),
        );
        const fileName = 'a "b"\nç.txt';
        const typed = await share(hash, {
          expiresInS: 60,
          contentType: "text/plain; charset=utf-8",
          fileName,
          disposition: "attachment",
        }).catch((error: unknown) => {
          if (isStoreError(error) && error.kind === "unsupported") return undefined;
          throw error;
        });
        if (typed) {
          const answer = await (options.fetch ?? fetch)(typed.url);
          assert(answer.ok, `reading the typed link gave status ${answer.status}`);
          assert(
            same(new Uint8Array(await answer.arrayBuffer()), bytes),
            "the typed link served different bytes",
          );
          assert(
            answer.headers.get("content-type") === "text/plain; charset=utf-8",
            `the typed link answered content-type ${answer.headers.get("content-type")}`,
          );
          assert(
            answer.headers.get("content-disposition") ===
              contentDispositionFor("attachment", fileName),
            `the typed link answered content-disposition ${answer.headers.get("content-disposition")}`,
          );
        }
        const max = (await store.describe()).operations.share.maxExpiresInS;
        if (typeof max === "number") {
          assert(
            Number.isSafeInteger(max) && max > 0,
            `maxExpiresInS ${max} is not a positive integer`,
          );
          await rejectsWith("invalid_input", "share past the store's longest link", () =>
            share(hash, { expiresInS: max + 1 }),
          );
        }
      },
    ],
    [
      "upload link",
      async () => {
        const store = await open();
        if (!store.uploadLink) throw new Skip("the store offers no uploadLink");
        const uploadLink = store.uploadLink.bind(store);
        const bytes = dataFor("upload link", 40);
        const hash = sha256(bytes);
        written.add(hash);
        const before = Date.now();
        const link = await uploadLink(hash, { size: bytes.length, expiresInS: 60 });
        const protocol = new URL(link.url).protocol;
        assert(protocol === "http:" || protocol === "https:", `link ${link.url} is not http(s)`);
        assert(link.method === "PUT", `link method ${link.method} is not PUT`);
        assert(
          typeof link.headers === "object" &&
            link.headers !== null &&
            Object.getPrototypeOf(link.headers) === Object.prototype &&
            Object.values(link.headers).every((v) => typeof v === "string"),
          "link headers is not a plain object of strings",
        );
        assert(
          Number.isInteger(link.expiresInS) && link.expiresInS >= 1 && link.expiresInS <= 60,
          `link expiresInS ${link.expiresInS} is not an integer in 1..60`,
        );
        assert(link.expiresAt instanceof Date, "link expiresAt is not a Date");
        assert(link.expiresAt.getTime() > Date.now(), "link expiresAt is not in the future");
        assert(
          link.expiresAt.getTime() <= before + 60_000 + 5_000,
          "link expiresAt is later than 60 seconds ahead",
        );
        if (link.expiresInS < 60) {
          assert(
            link.limitedBy === "credential",
            "a shorter link does not say limitedBy credential",
          );
        } else {
          assert(
            link.limitedBy === undefined,
            `a full-length link says limitedBy ${link.limitedBy}`,
          );
        }
        const send = (body: Uint8Array) =>
          (options.fetch ?? fetch)(link.url, {
            method: link.method,
            headers: link.headers,
            body: body as Uint8Array<ArrayBuffer>,
          });
        const short = await send(bytes.subarray(0, bytes.length - 1));
        assert(!short.ok, `a body one byte short was accepted with status ${short.status}`);
        await short.arrayBuffer();
        assert((await store.has(hash)) === false, "a short upload left the blob visible");
        const good = await send(bytes);
        assert(good.ok, `uploading through the link gave status ${good.status}`);
        await good.arrayBuffer();
        assert(same(await store.get(hash), bytes), "the uploaded blob reads back different bytes");
        const again = await send(bytes);
        assert(!again.ok, `a second upload through the link gave status ${again.status}`);
        await again.arrayBuffer();
        assert(same(await store.get(hash), bytes), "a repeated upload changed the blob");
        await rejectsWith("invalid_input", "uploadLink with expiresInS 0", () =>
          uploadLink(hash, { size: bytes.length, expiresInS: 0 }),
        );
        await rejectsWith("invalid_input", "uploadLink with a negative size", () =>
          uploadLink(hash, { size: -1, expiresInS: 60 }),
        );
        const max = (await store.describe()).operations.upload.maxExpiresInS;
        if (typeof max === "number") {
          await rejectsWith("invalid_input", "uploadLink past the store's longest link", () =>
            uploadLink(hash, { size: bytes.length, expiresInS: max + 1 }),
          );
        }
      },
    ],
    [
      "put stream",
      async () => {
        const store = await open();
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        for (const size of [0, 1, 1024 * 1024]) {
          const bytes = dataFor(`put stream ${size}`, size);
          const hash = sha256(bytes);
          written.add(hash);
          assert(
            (await store.putStream(hash, streamOf(bytes), { size })) === hash,
            `putStream returned a hash other than the sha256 hex for ${size} bytes`,
          );
          assert((await store.has(hash)) === true, `has is false after putStream of ${size} bytes`);
          assert(
            same(await store.get(hash), bytes),
            `get differs after putStream of ${size} bytes`,
          );
        }
      },
    ],
    [
      "stream mismatch",
      async () => {
        const store = await open();
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        const wanted = dataFor("stream mismatch A", 64);
        const hash = sha256(wanted);
        written.add(hash);
        const other = dataFor("stream mismatch B", 64);
        await rejectsWith("hash_mismatch", "putStream of other bytes", () =>
          store.putStream(hash, streamOf(other), { size: other.length }),
        );
        assert(
          (await store.has(hash)) === false,
          "the key is visible after a mismatched putStream",
        );
        await rejectsWith("hash_mismatch", "putStream with a wrong size", () =>
          store.putStream(hash, streamOf(wanted), { size: wanted.length + 1 }),
        );
        assert((await store.has(hash)) === false, "the key is visible after a wrong size");
        await store.putStream(hash, streamOf(wanted), { size: wanted.length });
        const longer = dataFor("stream mismatch C", 96);
        await rejectsWith("hash_mismatch", "putStream of other bytes to a held key", () =>
          store.putStream(hash, streamOf(longer), { size: longer.length }),
        );
        assert(
          same(await store.get(hash), wanted),
          "a mismatched putStream to a held key changed the object",
        );
      },
    ],
    [
      "upload in progress",
      async () => {
        const store = await open();
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        // Large enough that adapters which upload in parts send several.
        const bytes = dataFor("upload in progress", 12 * 1024 * 1024 + 1);
        const hash = sha256(bytes);
        written.add(hash);
        let early: boolean | undefined;
        const source = pausedStream(bytes, async () => {
          await pause(50);
          early = await store.has(hash);
        });
        await store.putStream(hash, source, { size: bytes.length });
        assert(early === false, "the key is visible before the upload is complete");
        assert((await store.has(hash)) === true, "has is false after a 12 MiB upload");
        assert(same(await store.get(hash), bytes), "get differs after a 12 MiB upload");
      },
    ],
    [
      "broken upload",
      async () => {
        const store = await open();
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        const bytes = dataFor("broken upload", 256 * 1024);
        const hash = sha256(bytes);
        written.add(hash);
        const source = pausedStream(bytes, async () => {
          throw new Error("the source broke");
        });
        await rejectsWith("invalid_input", "putStream of a source that breaks", () =>
          store.putStream(hash, source, { size: bytes.length }),
        );
        assert((await store.has(hash)) === false, "the key is visible after a broken upload");
      },
    ],
    [
      "put unhashed",
      async () => {
        const store = await open();
        if (!hasLocalFiles()) throw new Skip("the runtime has no file system");
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        const tempDir = await mkdtemp(join(tmpdir(), "grovestore-suite-"));
        const noTempLeft = async (what: string) =>
          assert((await readdir(tempDir)).length === 0, `${what} left a temporary file`);
        const noop = async () => {};
        try {
          for (const size of [0, 1024 * 1024]) {
            const bytes = dataFor(`put unhashed ${size}`, size);
            const hash = sha256(bytes);
            written.add(hash);
            const stored = await store.put(pausedStream(bytes, noop), { tempDir });
            assert(stored === hash, `put of a stream returned ${stored} for ${size} bytes`);
            assert((await store.has(hash)) === true, `has is false after ${size} unhashed bytes`);
            assert(same(await store.get(hash), bytes), `get differs after ${size} unhashed bytes`);
            await noTempLeft(`put of a stream of ${size} bytes`);
          }

          const broken = dataFor("put unhashed broken", 256 * 1024);
          const brokenHash = sha256(broken);
          written.add(brokenHash);
          await rejectsWith("invalid_input", "put of a stream of a source that breaks", () =>
            store.put(
              pausedStream(broken, async () => {
                throw new Error("the source broke");
              }),
              { tempDir },
            ),
          );
          assert(
            (await store.has(brokenHash)) === false,
            "the key is visible after a broken unhashed upload",
          );
          await noTempLeft("a broken put of a stream");

          const long = dataFor("put unhashed long", 256 * 1024);
          const longHash = sha256(long);
          written.add(longHash);
          await rejectsWith("invalid_input", "put of a stream past maxSize", () =>
            store.put(pausedStream(long, noop), { maxSize: 100 * 1024, tempDir }),
          );
          assert(
            (await store.has(longHash)) === false,
            "the key is visible after an unhashed upload past maxSize",
          );
          await noTempLeft("a put of a stream past maxSize");

          const aborted = dataFor("put unhashed aborted", 256 * 1024);
          const abortedHash = sha256(aborted);
          written.add(abortedHash);
          const controller = new AbortController();
          const reason = new Error("aborted during put of a stream");
          const source = pausedStream(aborted, async () => {
            controller.abort(reason);
            await new Promise(() => {});
          });
          await within(
            CANCEL_BOUND_MS,
            "an aborted put of a stream",
            rejectsWithReason(reason, "put of a stream aborted mid-way", () =>
              store.put(source, { tempDir, signal: controller.signal }),
            ),
          );
          assert(
            (await store.has(abortedHash)) === false,
            "the key is visible after an aborted put of a stream",
          );
          await noTempLeft("an aborted put of a stream");
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      },
    ],
    [
      "get stream",
      async () => {
        const store = await open();
        for (const size of [0, 1, 1024 * 1024]) {
          const bytes = dataFor(`get stream ${size}`, size);
          const hash = await seed(store, bytes);
          assert(
            same(await readAll(await store.getStream(hash)), bytes),
            `getStream returned different bytes for ${size} bytes`,
          );
        }
        const absent = sha256(dataFor("get stream absent", 8));
        let outcome = "resolved";
        try {
          await readAll(await store.getStream(absent));
        } catch (error) {
          outcome = error instanceof StoreError ? error.kind : "other";
        }
        assert(outcome === "not_found", `getStream of an absent hash gave ${outcome}`);
        if (place) {
          const hash = sha256(dataFor("get stream A", 32));
          written.add(hash);
          await place(hash, dataFor("get stream B", 32));
          await rejectsWith("hash_mismatch", "reading planted wrong bytes to the end", async () =>
            readAll(await store.getStream(hash)),
          );
        }
      },
    ],
    [
      "range",
      async () => {
        const store = await open();
        const read = store.getRangeUnverified?.bind(store);
        if (!read) throw new Skip("the store offers no range read");
        const bytes = dataFor("range", 3000);
        const hash = await seed(store, bytes);
        const cases: [ByteRange, Uint8Array][] = [
          [{ offset: 100, length: 50 }, bytes.subarray(100, 150)],
          [{ offset: 2990 }, bytes.subarray(2990)],
          [{ offset: 2990, length: 100 }, bytes.subarray(2990)],
          [{ offset: 3000 }, new Uint8Array(0)],
          [{ offset: 10000 }, new Uint8Array(0)],
          [{ offset: 0 }, bytes],
        ];
        for (const [range, wanted] of cases) {
          assert(
            same(await readAll(await read(hash, range)), wanted),
            `getRangeUnverified returned the wrong bytes for ${JSON.stringify(range)}`,
          );
        }
        const empty = await seed(store, new Uint8Array(0));
        for (const range of [{ offset: 0 }, { offset: 0, length: 10 }]) {
          assert(
            (await readAll(await read(empty, range))).length === 0,
            `getRangeUnverified of an empty blob returned bytes for ${JSON.stringify(range)}`,
          );
        }
        await rejectsWith("not_found", "range of an absent hash", async () =>
          readAll(await read(sha256(dataFor("range absent", 8)), { offset: 0 })),
        );
        for (const range of [{ offset: -1 }, { offset: 1.5 }, { offset: 0, length: 0 }]) {
          await rejectsWith("invalid_input", `range ${JSON.stringify(range)}`, async () =>
            readAll(await read(hash, range)),
          );
        }
        if (place) {
          const planted = dataFor("range planted B", 64);
          const wrongHash = sha256(dataFor("range planted A", 64));
          written.add(wrongHash);
          await place(wrongHash, planted);
          assert(
            same(
              await readAll(await read(wrongHash, { offset: 8, length: 16 })),
              planted.subarray(8, 24),
            ),
            "a range of planted wrong bytes was not returned as placed",
          );
        }
      },
    ],
    [
      "files",
      async () => {
        const store = await open();
        if (!hasLocalFiles()) throw new Skip("the runtime has no file system");
        const folder = await mkdtemp(join(tmpdir(), "grovestore-suite-"));
        try {
          if (await putSupported(store)) {
            const bytes = dataFor("files", 3000);
            const source = join(folder, "source");
            await writeFile(source, bytes);
            written.add(sha256(bytes));
            const hash = await store.putFile(source);
            assert(hash === sha256(bytes), "putFile returned a hash other than the sha256 hex");
            const copy = join(folder, "copy");
            await store.getFile(hash, copy);
            assert(same(new Uint8Array(await readFile(copy)), bytes), "getFile wrote other bytes");
          } else if (!place) {
            throw new Skip("the store takes no put and no place was given");
          }
          if (place) {
            const hash = sha256(dataFor("files A", 32));
            written.add(hash);
            await place(hash, dataFor("files B", 32));
            const target = join(folder, "wrong");
            await rejectsWith("hash_mismatch", "getFile of planted wrong bytes", () =>
              store.getFile(hash, target),
            );
            const exists = await stat(target).then(
              () => true,
              () => false,
            );
            assert(!exists, "getFile left a file at the path after a mismatch");
            const names = await readdir(folder);
            assert(
              !names.some((name) => name.endsWith(".tmp")),
              "getFile left a temporary file after a mismatch",
            );
          }
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      },
    ],
    [
      "abort before the call",
      async () => {
        const store = await open();
        const reason = new Error("aborted before the call");
        const signal = AbortSignal.abort(reason);
        const bytes = dataFor("abort before the call", 32);
        const hash = sha256(bytes);
        written.add(hash);
        const canPut = await putSupported(store);
        const calls: [string, () => Promise<unknown>][] = [
          ["describe", () => store.describe({ signal })],
          ["get", () => store.get(hash, { signal })],
          ["has", () => store.has(hash, { signal })],
          ["stat", () => store.stat(hash, { signal })],
          ["getStream", () => store.getStream(hash, { signal })],
          ["getFile", () => store.getFile(hash, join(tmpdir(), "grovestore-never"), { signal })],
        ];
        if (canPut) {
          calls.push(
            ["put", () => store.put(bytes, { signal })],
            [
              "putStream",
              () => store.putStream(hash, streamOf(bytes), { size: bytes.length, signal }),
            ],
            ["putFile", () => store.putFile(join(tmpdir(), "grovestore-never"), { signal })],
            ["put of a stream", () => store.put(streamOf(bytes), { signal })],
          );
        }
        const { getRangeUnverified, list, listEntries, remove, removeIf, share, uploadLink } =
          store;
        if (getRangeUnverified) {
          calls.push([
            "getRangeUnverified",
            () => getRangeUnverified.call(store, hash, { offset: 0 }, { signal }),
          ]);
        }
        if (list) {
          calls.push([
            "list",
            async () => {
              for await (const _ of list.call(store, { signal }));
            },
          ]);
        }
        if (listEntries) {
          calls.push([
            "listEntries",
            async () => {
              for await (const _ of listEntries.call(store, { signal }));
            },
          ]);
        }
        if (remove) calls.push(["remove", () => remove.call(store, hash, { signal })]);
        if (removeIf) {
          calls.push([
            "removeIf",
            () => removeIf.call(store, hash, { notWrittenAfter: Number.MAX_VALUE }, { signal }),
          ]);
        }
        if (share) calls.push(["share", () => share.call(store, hash, { expiresInS: 60, signal })]);
        if (uploadLink) {
          calls.push([
            "uploadLink",
            () => uploadLink.call(store, hash, { size: bytes.length, expiresInS: 60, signal }),
          ]);
        }
        for (const [name, run] of calls) {
          await rejectsWithReason(reason, `${name} with an aborted signal`, run);
        }
        assert((await store.has(hash)) === false, "an aborted put left the key visible");
      },
    ],
    [
      "abort put stream",
      async () => {
        const store = await open();
        if (!(await putSupported(store))) throw new Skip("the store accepts no put");
        const bytes = dataFor("abort put stream", 256 * 1024);
        const hash = sha256(bytes);
        written.add(hash);
        const controller = new AbortController();
        const reason = new Error("aborted during putStream");
        const source = pausedStream(bytes, async () => {
          controller.abort(reason);
          await new Promise(() => {});
        });
        await within(
          CANCEL_BOUND_MS,
          "an aborted putStream",
          rejectsWithReason(reason, "putStream aborted mid-way", () =>
            store.putStream(hash, source, { size: bytes.length, signal: controller.signal }),
          ),
        );
        assert((await store.has(hash)) === false, "the key is visible after an aborted putStream");
      },
    ],
    [
      "abort get stream",
      async () => {
        const store = await open();
        const bytes = dataFor("abort get stream", 4 * 1024 * 1024);
        const hash = await seed(store, bytes);
        const controller = new AbortController();
        const reason = new Error("aborted during getStream");
        const reader = (await store.getStream(hash, { signal: controller.signal })).getReader();
        const pending = reader.read();
        controller.abort(reason);
        await within(
          CANCEL_BOUND_MS,
          "reading an aborted getStream",
          rejectsWithReason(reason, "reading an aborted getStream", async () => {
            await pending;
            for (;;) {
              if ((await reader.read()).done) return;
            }
          }),
        );
      },
    ],
    [
      "abort list",
      async () => {
        const store = await open();
        const { list, listEntries } = store;
        if (!list && !listEntries) throw new Skip("the store offers no list");
        await seed(store, dataFor("abort list 1", 20));
        await seed(store, dataFor("abort list 2", 21));
        const listings: [string, (options: { signal: AbortSignal }) => AsyncIterable<unknown>][] =
          [];
        if (list) listings.push(["list", (o) => list.call(store, o)]);
        if (listEntries) listings.push(["listEntries", (o) => listEntries.call(store, o)]);
        for (const [name, start] of listings) {
          const controller = new AbortController();
          const reason = new Error(`aborted during ${name}`);
          const entries = start({ signal: controller.signal })[Symbol.asyncIterator]();
          // Outside the bound: the first page takes as long as the backend needs.
          assert(!(await entries.next()).done, `${name} yielded nothing to abort`);
          controller.abort(reason);
          await within(
            CANCEL_BOUND_MS,
            `an aborted ${name}`,
            rejectsWithReason(reason, `${name} aborted mid-iteration`, async () => {
              while (!(await entries.next()).done);
            }),
          );
        }
      },
    ],
    [
      "abort get file",
      async () => {
        const store = await open();
        if (!hasLocalFiles()) throw new Skip("the runtime has no file system");
        const bytes = dataFor("abort get file", 4 * 1024 * 1024);
        const hash = await seed(store, bytes);
        const folder = await mkdtemp(join(tmpdir(), "grovestore-suite-"));
        try {
          const target = join(folder, "target");
          const before = dataFor("abort get file before", 16);
          await writeFile(target, before);
          const controller = new AbortController();
          const reason = new Error("aborted during getFile");
          const pending = store.getFile(hash, target, { signal: controller.signal });
          controller.abort(reason);
          await within(
            CANCEL_BOUND_MS,
            "an aborted getFile",
            rejectsWithReason(reason, "getFile aborted mid-way", () => pending),
          );
          assert(
            same(new Uint8Array(await readFile(target)), before),
            "an aborted getFile changed the target",
          );
          const names = await readdir(folder);
          assert(
            !names.some((name) => name.endsWith(".tmp")),
            "an aborted getFile left a temporary file",
          );
        } finally {
          await rm(folder, { recursive: true, force: true });
        }
      },
    ],
    [
      "every error kind",
      async () => {
        const probe = await open();
        const operations: ("open" | "describe" | "get" | "has" | "put")[] = [
          "open",
          "describe",
          "get",
          "has",
        ];
        if (await putSupported(probe)) operations.push("put");
        const hash = sha256(dataFor("every error kind", 16));
        for (const kind of STORE_ERROR_KINDS) {
          for (const operation of operations) {
            const faulty = withStoreFaults(adapter, (call) =>
              call.operation === operation ? kind : undefined,
            );
            const what = `${kind} on ${operation}`;
            await rejectsWith(kind, what, async () => {
              const store = await openWith(faulty);
              if (operation === "describe") return store.describe();
              if (operation === "get") return store.get(hash);
              if (operation === "has") return store.has(hash);
              if (operation === "put") return store.put(dataFor("every error kind put", 8));
            });
          }
        }
      },
    ],
  ];

  const results: StoreSuiteCheck[] = [];
  for (const [name, run] of checks) {
    try {
      await run();
      results.push({ name, status: "passed" });
    } catch (error) {
      if (error instanceof Skip) {
        results.push({ name, status: "skipped", error: error.message });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ name, status: "failed", error: message });
      }
    }
  }
  await clear();
  return {
    passed: results.every((check) => check.status !== "failed"),
    checks: results,
    skipped: results.filter((check) => check.status === "skipped").map((check) => check.name),
  };
}
