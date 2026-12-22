import { createWriteStream } from "node:fs";
import { openAsBlob } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import type { BlobStore } from "./blob-store.ts";
import { isStoreError } from "./blob-store.ts";
import {
  type FileEntry,
  type FileStore,
  openFiles,
  type PutSource,
  type SweepOptions,
  StoreError,
} from "./core.ts";
import { TID } from "./blob-store-files.ts";
import { syncStores } from "./blob-store-sync.ts";
import {
  ClosedPipe,
  EXIT_AMBIGUOUS,
  EXIT_DONE,
  EXIT_FAILED,
  EXIT_NOT_DONE,
  EXIT_NOT_FOUND,
  EXIT_USAGE,
  Exit,
  errorLine,
  openStore,
  quietPipes,
  redact,
  USAGE,
  writeBytes,
  writeError,
  writeLine,
} from "./cli-common.ts";

export const FILE_COMMANDS = [
  "put",
  "get",
  "ls",
  "find",
  "stat",
  "cp",
  "mv",
  "rm",
  "share",
  "sync",
  "import",
  "sweep",
] as const;

type OptionSpec = Record<string, { type: "boolean" | "string" }>;
const flag = { type: "boolean" } as const;
const text = { type: "string" } as const;
const OPTIONS: Record<string, OptionSpec> = {
  put: { type: text, compress: flag, expires: text, replace: flag },
  get: {},
  ls: {},
  find: {},
  stat: {},
  cp: {},
  mv: { yes: flag },
  rm: { yes: flag },
  share: { "expires-in": text },
  sync: { mirror: flag, "allow-empty-source": flag, yes: flag },
  import: { "dry-run": flag },
  sweep: {
    "check-markers": flag,
    "keep-written-within-ms": text,
    from: text,
    before: text,
    after: text,
    yes: flag,
  },
};
/** Fewest and most positionals after the command, the store URI included. */
const ARITY: Record<string, [number, number]> = {
  put: [2, 3],
  get: [2, 3],
  ls: [1, 2],
  find: [2, 2],
  stat: [2, 2],
  cp: [3, 3],
  mv: [3, 3],
  rm: [2, 2],
  share: [2, 2],
  sync: [2, 2],
  import: [2, 2],
  sweep: [1, 1],
};

interface Context {
  json: boolean;
  values: Record<string, string | boolean | undefined>;
}

const jsonOf = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item instanceof Error
      ? { kind: isStoreError(item) ? item.kind : "error", message: item.message }
      : item,
  );

const entryLine = (entry: FileEntry): string =>
  [entry.id, entry.originalSize ?? entry.size, entry.storedAt.toISOString(), entry.name ?? ""].join(
    "\t",
  );

const show = (ctx: Context, value: unknown, line: string) =>
  writeLine(ctx.json ? jsonOf(value) : line);

const showEntry = (ctx: Context, entry: FileEntry) => show(ctx, entry, entryLine(entry));

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const ID_FORM = new RegExp(`^${TID.source.slice(1, -1)}(/.*)?$`);

/** The one entry a name or id stands for; several entries of a name are listed and end the command. */
async function resolveEntry(ctx: Context, files: FileStore, arg: string): Promise<FileEntry> {
  if (ID_FORM.test(arg)) {
    try {
      return await files.get(arg);
    } catch (error) {
      if (!(isStoreError(error) && (error.kind === "invalid_input" || error.kind === "not_found")))
        throw error;
    }
  }
  const found = await collect(files.byName(arg));
  const [only] = found;
  if (!only) throw new StoreError("not_found", `No file is named "${arg}"`);
  if (found.length === 1) return only;
  await ambiguous(ctx, arg, found);
  throw new Exit(EXIT_AMBIGUOUS);
}

async function ambiguous(ctx: Context, name: string, found: FileEntry[]): Promise<void> {
  for (const entry of found) await showEntry(ctx, entry);
  await writeError(`grovestore: ${found.length} files share the name "${name}"; pass an id`);
}

const asNumber = (value: string | boolean | undefined, what: string): number | undefined => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (typeof value !== "string" || value.trim() === "" || !Number.isSafeInteger(n) || n < 0)
    throw new UsageError(`${what} is a whole number`);
  return n;
};

class UsageError extends Error {}

const stdinSource = (): PutSource =>
  Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;

async function copyOf(
  files: FileStore,
  entry: FileEntry,
  name: string,
  replaces?: string,
): Promise<FileEntry> {
  return files.put(await files.read(entry), {
    name,
    contentType: entry.contentType,
    metadata: entry.metadata,
    compress: entry.encoding === "gzip",
    replaces,
  });
}

async function runCommand(
  command: string,
  uri: string,
  args: string[],
  ctx: Context,
): Promise<number> {
  const yes = ctx.values.yes === true;
  if (command === "sync") {
    const target = args[0] as string;
    const mirror = ctx.values.mirror === true;
    const options = { mirror, allowEmptySource: ctx.values["allow-empty-source"] === true };
    const source = await openStore(uri);
    const sink = await openStore(target);
    const result = await syncStores(source, sink, {
      ...options,
      dryRun: mirror && !yes,
    });
    const { plan } = result;
    await show(
      ctx,
      result,
      Object.entries(plan)
        .map(([key, list]) => `${key}\t${list.length}`)
        .join("\t"),
    );
    const removes = plan.removeEntries.length + plan.removeFiles.length > 0;
    if (mirror && !yes && removes) {
      await writeError("grovestore: nothing was changed; rerun with --yes to mirror");
      return EXIT_NOT_DONE;
    }
    return EXIT_DONE;
  }
  const store: BlobStore = await openStore(uri);
  const files = openFiles(store);
  const [first, second] = args;
  switch (command) {
    case "put": {
      const name = first as string;
      let replaces: string | undefined;
      if (ctx.values.replace === true) {
        const found = await collect(files.byName(name));
        if (found.length > 1) {
          await ambiguous(ctx, name, found);
          return EXIT_AMBIGUOUS;
        }
        replaces = found[0]?.id;
      }
      let expiresAt: Date | undefined;
      if (typeof ctx.values.expires === "string") {
        expiresAt = new Date(ctx.values.expires);
        if (Number.isNaN(expiresAt.getTime())) throw new UsageError("--expires is a date");
      }
      const source =
        second === undefined || second === "-" ? stdinSource() : await openAsBlob(second);
      const entry = await files.put(source, {
        name,
        contentType: ctx.values.type as string | undefined,
        compress: ctx.values.compress === true,
        expiresAt,
        replaces,
      });
      await showEntry(ctx, entry);
      return EXIT_DONE;
    }
    case "get": {
      const entry = await resolveEntry(ctx, files, first as string);
      const stream = await files.read(entry);
      if (second === undefined || second === "-") {
        for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>)
          await writeBytes(chunk);
      } else {
        await pipeline(
          Readable.fromWeb(stream as import("node:stream/web").ReadableStream),
          createWriteStream(second as string),
        );
      }
      return EXIT_DONE;
    }
    case "ls":
    case "find": {
      const query = command === "ls" ? { prefix: first ?? "" } : { pattern: first as string };
      for await (const entry of files.find(query)) await showEntry(ctx, entry);
      return EXIT_DONE;
    }
    case "stat":
      await showEntry(ctx, await resolveEntry(ctx, files, first as string));
      return EXIT_DONE;
    case "cp": {
      const entry = await resolveEntry(ctx, files, first as string);
      await showEntry(ctx, await copyOf(files, entry, second as string));
      return EXIT_DONE;
    }
    case "mv": {
      const entry = await resolveEntry(ctx, files, first as string);
      if (!yes) {
        const plan = { action: "would move", id: entry.id, name: entry.name, to: second };
        await show(ctx, plan, `would move\t${entry.id}\t${entry.name ?? ""}\t${second}`);
        await writeError("grovestore: nothing was changed; rerun with --yes to move");
        return EXIT_NOT_DONE;
      }
      await showEntry(ctx, await copyOf(files, entry, second as string, entry.id));
      return EXIT_DONE;
    }
    case "rm": {
      const entry = await resolveEntry(ctx, files, first as string);
      if (!yes) {
        await show(
          ctx,
          { action: "would remove", id: entry.id, name: entry.name },
          `would remove\t${entry.id}\t${entry.name ?? ""}`,
        );
        await writeError("grovestore: nothing was changed; rerun with --yes to remove");
        return EXIT_NOT_DONE;
      }
      const removed = await files.remove(entry.id);
      await show(
        ctx,
        { removed, id: entry.id },
        `${removed ? "removed" : "not removed"}\t${entry.id}`,
      );
      return EXIT_DONE;
    }
    case "share": {
      const entry = await resolveEntry(ctx, files, first as string);
      const seconds = asNumber(ctx.values["expires-in"], "--expires-in") ?? 3600;
      if (!store.share)
        throw new StoreError("unsupported", "This store cannot share files", {
          details: { operation: "share" },
        });
      const link = await store.share(entry.hash, {
        expiresInS: seconds,
        fileName: entry.name?.split("/").pop() || undefined,
        contentType: entry.contentType,
      });
      const result = {
        id: entry.id,
        url: link.url,
        expiresAt: link.expiresAt,
        ...(entry.encoding ? { encoding: entry.encoding } : {}),
      };
      // The link is the result asked for: it is the one line not redacted.
      await writeShare(ctx, result);
      return EXIT_DONE;
    }
    case "import": {
      let failed = false;
      for await (const finding of files.importOriginals({
        prefix: first as string,
        dryRun: ctx.values["dry-run"] === true,
      })) {
        if (finding.kind === "failed") failed = true;
        const detail =
          finding.kind === "failed"
            ? finding.error.message
            : finding.kind === "planned"
              ? String(finding.size)
              : finding.kind === "imported"
                ? finding.entry.id
                : finding.kind === "skipped"
                  ? finding.id
                  : "";
        await show(ctx, finding, `${finding.kind}\t${finding.key}\t${detail}`);
      }
      return failed ? EXIT_FAILED : EXIT_DONE;
    }
    case "sweep": {
      const options: SweepOptions = {
        delete: yes,
        checkMarkers: ctx.values["check-markers"] === true,
        keepWrittenWithinMs: asNumber(
          ctx.values["keep-written-within-ms"],
          "--keep-written-within-ms",
        ),
        from: ctx.values.from as string | undefined,
        before: ctx.values.before as string | undefined,
        after: ctx.values.after as string | undefined,
      };
      let any = false;
      for await (const finding of files.sweep(options)) {
        any = true;
        await show(
          ctx,
          finding,
          `${finding.kind}\t${finding.hash}\t${finding.deleted ? "deleted" : "reported"}`,
        );
      }
      if (any && !yes) {
        await writeError("grovestore: nothing was removed; rerun with --yes to remove");
        return EXIT_NOT_DONE;
      }
      return EXIT_DONE;
    }
  }
  return EXIT_USAGE;
}

async function writeShare(
  ctx: Context,
  result: { id: string; url: string; expiresAt: Date; encoding?: string },
): Promise<void> {
  const { url, ...rest } = result;
  const line = ctx.json
    ? jsonOf({ ...rest, url: "\u0000" })
    : [result.id, "\u0000", result.expiresAt.toISOString()].join("\t");
  const [before = "", after = ""] = line.split("\u0000");
  const full = `${redact(before)}${ctx.json ? JSON.stringify(url).slice(1, -1) : url}${redact(after)}`;
  await writeBytes(new TextEncoder().encode(`${full}\n`));
}

/** Runs one file command; resolves to the exit code. */
export async function runFiles(command: string, argv: string[]): Promise<number> {
  quietPipes();
  const spec = OPTIONS[command] as OptionSpec;
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: { ...spec, json: flag, help: flag },
    });
  } catch {
    await writeError(USAGE);
    return EXIT_USAGE;
  }
  const [min, max] = ARITY[command] as [number, number];
  const positionals = parsed.positionals;
  if (parsed.values.help === true) {
    await writeLine(USAGE);
    return EXIT_DONE;
  }
  if (positionals.length < min || positionals.length > max) {
    await writeError(USAGE);
    return EXIT_USAGE;
  }
  const ctx: Context = {
    json: parsed.values.json === true,
    values: parsed.values as Context["values"],
  };
  try {
    return await runCommand(command, positionals[0] as string, positionals.slice(1), ctx);
  } catch (error) {
    if (error instanceof Exit) return error.code;
    if (error instanceof ClosedPipe) return EXIT_DONE;
    if (error instanceof UsageError) {
      await writeError(`grovestore: ${error.message}`).catch(() => {});
      return EXIT_USAGE;
    }
    try {
      await writeError(errorLine(error));
    } catch {}
    return isStoreError(error) && error.kind === "not_found" ? EXIT_NOT_FOUND : EXIT_FAILED;
  }
}
