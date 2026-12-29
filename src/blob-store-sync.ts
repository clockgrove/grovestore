import { DEFAULT_BULK_CONCURRENCY, runMany } from "./blob-store-bulk.ts";
import {
  type BlobStore,
  type CallOptions,
  type PreparedRemoval,
  removalPreparerOf,
  type RecordStore,
  recordsOf,
  StoreError,
  streamHead,
} from "./blob-store-core.ts";
import {
  checkEntryNames,
  entryFrom,
  type FileEntry,
  entryWriteOptions,
  publishEntry,
  openFiles,
  parseMarker,
  TID,
} from "./blob-store-files.ts";
import { NAME_KEY } from "./blob-store-files-names.ts";
import {
  contentClaim,
  type RuleSet,
  rulesOf,
  STREAM_CLAIM,
  type StreamClaim,
} from "./blob-store-rules.ts";
import { detectType, HEAD_BYTES } from "./blob-store-sniff.ts";

export interface SyncOptions extends CallOptions {
  /** Remove target entries and files the source lacks; default false. */
  mirror?: boolean;
  /** Let mirror run when the source holds no entries and no files; default false. */
  allowEmptySource?: boolean;
  /** Return the plan without changing the target; default false. */
  dryRun?: boolean;
  /** How many calls run at once; default DEFAULT_BULK_CONCURRENCY. */
  concurrency?: number;
}

/** What a sync does, each list sorted ascending: files are hashes, entries are ids. */
export interface SyncPlan {
  copyFiles: string[];
  copyEntries: string[];
  removeEntries: string[];
  removeFiles: string[];
}

export interface SyncResult {
  plan: SyncPlan;
  dryRun: boolean;
}

interface SourceEntry extends FileEntry {
  key: string;
  bytes: Uint8Array;
}

const unsupported = (message: string, operation: string) =>
  new StoreError("unsupported", message, { details: { operation } });

const idOfKey = (key: string): string | undefined => {
  if (key.startsWith("unnamed/")) {
    const tid = key.slice(8);
    return TID.test(tid) ? tid : undefined;
  }
  const match = NAME_KEY.exec(key);
  return match ? `${match[2]}/${match[1]}` : undefined;
};

async function listKeys(records: RecordStore, prefix: string, signal?: AbortSignal) {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await records.list(prefix, cursor === undefined ? { signal } : { cursor, signal });
    keys.push(...page.keys);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return keys;
}

async function entryIds(records: RecordStore, signal?: AbortSignal): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const prefix of ["unnamed/", "names/"]) {
    for (const key of await listKeys(records, prefix, signal)) {
      const id = idOfKey(key);
      if (id !== undefined) ids.set(id, key);
    }
  }
  return ids;
}

const sorted = (items: Iterable<string>): string[] => [...items].sort();

function checkOptions(source: unknown, target: unknown, options: SyncOptions): void {
  const invalid = (message: string, option: string) =>
    new StoreError("invalid_input", message, { details: { option } });
  for (const store of [source, target])
    if (typeof store !== "object" || store === null)
      throw new StoreError("invalid_input", "A store is required");
  if (typeof options !== "object" || options === null)
    throw new StoreError("invalid_input", "options must be an object");
  const { concurrency } = options;
  if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1))
    throw invalid("concurrency must be a positive integer", "concurrency");
  for (const name of ["mirror", "allowEmptySource", "dryRun"] as const)
    if (options[name] !== undefined && typeof options[name] !== "boolean")
      throw invalid(`${name} must be a boolean`, name);
  options.signal?.throwIfAborted();
}

async function checkEntryTypes(
  source: BlobStore,
  rules: RuleSet,
  entries: Map<string, SourceEntry>,
  ids: string[],
  { concurrency, signal }: SyncOptions,
  needsHead: (contentType: string, hash: string) => boolean,
) {
  const heads = new Map<string, SourceEntry>();
  const claims: { key: string; contentType: string }[] = [];
  for (const id of ids) {
    const entry = entries.get(id) as SourceEntry;
    const { contentType, hash, encoding } = entry;
    if (contentType === undefined || !needsHead(contentType, hash)) continue;
    const key = encoding ? `${encoding}:${hash}` : hash;
    heads.set(key, entry);
    claims.push({ key, contentType });
  }

  const detected = new Map<string, string | undefined>();
  const reads = runMany(
    heads,
    async ([, entry], { signal }) => {
      const stream =
        !entry.encoding && source.getRangeUnverified
          ? await source.getRangeUnverified(
              entry.hash,
              { offset: 0, length: HEAD_BYTES },
              { signal },
            )
          : await openFiles(source).read(entry, { signal });
      return detectType(await streamHead(stream));
    },
    { concurrency, signal },
  );
  for await (const result of reads) {
    if (!result.ok) throw result.error;
    detected.set(result.input[0], result.value);
  }
  for (const { key, contentType } of claims) rules.checkType(contentType, detected.get(key));
}

async function plan(
  source: BlobStore,
  target: BlobStore,
  options: SyncOptions,
): Promise<{ steps: SyncPlan; entries: Map<string, SourceEntry> }> {
  const { signal, mirror = false, allowEmptySource = false } = options;
  const concurrency = options.concurrency ?? DEFAULT_BULK_CONCURRENCY;
  const from = recordsOf(source);
  const to = recordsOf(target);
  if (!from && !source.list)
    throw unsupported("The source can neither list nor keep entries", "list");

  const entries = new Map<string, SourceEntry>();
  if (from) {
    const keys = await entryIds(from, signal);
    const read = runMany(
      keys,
      async ([, key]) => {
        const bytes = await from.get(key, { signal });
        if (bytes === undefined) return undefined;
        return { key, bytes, ...entryFrom(bytes) } satisfies SourceEntry;
      },
      { concurrency, signal },
    );
    const idOf = new Map([...keys].map(([id, key]) => [key, id]));
    for await (const result of read) {
      if (!result.ok) throw result.error;
      if (result.value) entries.set(idOf.get(result.value.key) as string, result.value);
    }
  }
  if (entries.size > 0 && !to)
    throw unsupported("The target keeps no entries, so it cannot hold the source's", "files");

  const candidates = new Set<string>();
  if (source.list) for await (const hash of source.list({ signal })) candidates.add(hash);
  for (const entry of entries.values()) candidates.add(entry.hash);

  const targetIds = to ? await entryIds(to, signal) : new Map<string, string>();
  const copyEntries = sorted([...entries.keys()].filter((id) => !targetIds.has(id)));

  if (copyEntries.length > 0) checkEntryNames(target, copyEntries);
  const rules = rulesOf(target);
  if (rules)
    await checkEntryTypes(
      source,
      rules,
      entries,
      copyEntries,
      options,
      (type) => !rules.allowsType(type),
    );

  const wanted = sorted(candidates);
  const missing = new Set<string>();
  for await (const result of runMany(
    wanted,
    async (hash, work) => !(await target.has(hash, { signal: work.signal })),
    { concurrency, signal },
  )) {
    if (!result.ok) throw result.error;
    if (result.value) missing.add(result.input);
  }

  const removeEntries: string[] = [];
  const removeFiles: string[] = [];
  if (mirror) {
    if (entries.size === 0 && candidates.size === 0 && !allowEmptySource)
      throw new StoreError(
        "invalid_input",
        "The source holds nothing, so mirroring would empty the target",
        {
          details: { option: "allowEmptySource" },
        },
      );
    if (!target.list) throw unsupported("The target cannot list its files", "list");
    if (!target.removeIf && !target.remove)
      throw unsupported("The target cannot remove files", "remove");
    const gone = new Set([...targetIds.keys()].filter((id) => !entries.has(id)));
    removeEntries.push(...sorted(gone));
    const protectedHashes = new Set<string>();
    for (const entry of entries.values()) protectedHashes.add(entry.hash);
    if (to) {
      for (const key of await listKeys(to, "hashes/", signal)) {
        const marker = parseMarker(key);
        if (marker && !gone.has(marker.id)) protectedHashes.add(marker.hash);
      }
    }
    for await (const hash of target.list({ signal }))
      if (!candidates.has(hash) && !protectedHashes.has(hash)) removeFiles.push(hash);
    removeFiles.sort();
  }
  return {
    steps: { copyFiles: sorted(missing), copyEntries, removeEntries, removeFiles },
    entries,
  };
}

/** Copies the entries and files the target lacks from `source`, files first, so a stopped run leaves no entry without its file and a second run finishes. A file the target holds by its hash is skipped. `mirror` also removes target entries and files the source lacks, never a file another entry uses, and refuses an empty source unless `allowEmptySource`. `dryRun` returns the plan the run follows. */
export async function syncStores(
  source: BlobStore,
  target: BlobStore,
  options: SyncOptions = {},
): Promise<SyncResult> {
  checkOptions(source, target, options);
  const { signal, dryRun = false } = options;
  const concurrency = options.concurrency ?? DEFAULT_BULK_CONCURRENCY;
  const startedAt = Date.now();
  const { steps, entries } = await plan(source, target, options);
  if (dryRun) return { plan: steps, dryRun: true };

  const each = async <T>(items: T[], work: (item: T, signal: AbortSignal) => Promise<unknown>) => {
    for await (const result of runMany(items, (item, w) => work(item, w.signal), {
      concurrency,
      signal,
      stopOnError: true,
    }))
      if (!result.ok) throw result.error;
  };

  // Even an existing entry can supply a claim when its blob needs restoring.
  const groups = new Map<string, Map<string, SourceEntry>>();
  const rules = rulesOf(target);
  const newEntries = new Set(rules?.matchType ? steps.copyEntries : []);
  if (rules) {
    for (const id of sorted(entries.keys())) {
      const entry = entries.get(id) as SourceEntry;
      const group = groups.get(entry.hash) ?? new Map<string, SourceEntry>();
      const key = JSON.stringify([entry.encoding, entry.contentType]);
      if (!group.has(key) || newEntries.has(id)) group.set(key, entry);
      groups.set(entry.hash, group);
    }
  }

  function streamClaim({
    id,
    contentType,
    encoding,
    originalHash,
    originalSize,
  }: SourceEntry): StreamClaim {
    const claim: StreamClaim = contentClaim(contentType);
    claim.newEntry = newEntries.has(id);
    if (encoding === "gzip") {
      if (
        typeof originalHash !== "string" ||
        originalSize === undefined ||
        !Number.isSafeInteger(originalSize) ||
        originalSize < 0
      )
        throw new StoreError("invalid_input", "Missing or invalid gzip original");
      claim.gzip = { originalHash, originalSize };
    }
    return claim;
  }

  async function copy(hash: string, work: AbortSignal) {
    const { size } = await source.stat(hash, { signal: work });
    const group = groups.get(hash);
    const claims = group && Array.from(group.values(), streamClaim);
    const options = {
      ...(claims ? { [STREAM_CLAIM]: claims } : {}),
      ...entryWriteOptions,
      size,
      signal: work,
    };
    await target.putStream(hash, await source.getStream(hash, { signal: work }), options);
  }
  await each(steps.copyFiles, copy);

  signal?.throwIfAborted();
  const to = recordsOf(target);
  if (steps.copyEntries.length > 0 && to) {
    const written = new Set(steps.copyFiles);
    if (rules?.matchType)
      await checkEntryTypes(
        source,
        rules,
        entries,
        steps.copyEntries,
        options,
        (type, hash) => !written.has(hash) && rules.allowsType(type),
      );
    await each(steps.copyEntries, async (id, work) => {
      const { key, bytes, ...entry } = entries.get(id) as SourceEntry;
      await publishEntry(
        to,
        { ...entry, id },
        key,
        bytes,
        written.has(entry.hash) ? "written" : { restore: () => copy(entry.hash, work) },
        work,
      );
    });
  }

  signal?.throwIfAborted();
  const prepare = removalPreparerOf(target);
  const removals = new Map<string, PreparedRemoval>();
  if (prepare) {
    await each(steps.removeFiles, async (hash, work) => {
      removals.set(hash, await prepare(hash, { notWrittenAfter: startedAt }, work));
    });
  }
  if (steps.removeEntries.length > 0) {
    const files = openFiles(target);
    await each(steps.removeEntries, (id, work) => files.remove(id, { signal: work }));
  }

  signal?.throwIfAborted();
  await each(steps.removeFiles, async (hash, work) => {
    const remove = removals.get(hash);
    if (remove) await remove(work);
    else if (target.removeIf)
      await target.removeIf(hash, { notWrittenAfter: startedAt }, { signal: work });
    else await target.remove?.(hash, { signal: work });
  });
  return { plan: steps, dryRun: false };
}
