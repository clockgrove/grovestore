// Measures listing a `file` store of many blobs: stats before the first entry, time, and peak memory.
// Usage: node scripts/list-memory.ts [count]   (default 200000)
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import v8 from "node:v8";
import { openBlobStore } from "../src/index.ts";
import { sha256Hex } from "../src/sha256.ts";

v8.setFlagsFromString("--expose-gc");
const gc = (await import("node:vm")).runInNewContext("gc") as () => void;

const count = Number(process.argv[2] ?? 200000);
if (!Number.isInteger(count) || count < 1) throw new Error("count must be a positive integer");

const MiB = 1024 * 1024;
const counts = { stat: 0, dir: 0 };

function installCounters(): void {
  const { stat, lstat, opendir, readdir } = fsp;
  fsp.stat = ((...a: Parameters<typeof stat>) => {
    counts.stat++;
    return stat(...a);
  }) as typeof stat;
  fsp.lstat = ((...a: Parameters<typeof lstat>) => {
    counts.stat++;
    return lstat(...a);
  }) as typeof lstat;
  fsp.opendir = ((...a: Parameters<typeof opendir>) => {
    counts.dir++;
    return opendir(...a);
  }) as typeof opendir;
  fsp.readdir = ((...a: Parameters<typeof readdir>) => {
    counts.dir++;
    return readdir(...a);
  }) as typeof readdir;
  syncBuiltinESMExports();
}

interface Run {
  name: string;
  statsBeforeFirst: number;
  msToFirst: number;
  totalMs?: number;
  totalStats?: number;
  entries?: number;
  peakHeapMiB: number;
  peakRssMiB: number;
}

async function measure(
  name: string,
  open: () => AsyncIterable<unknown>,
  drain: boolean,
): Promise<Run> {
  gc();
  gc();
  const base = process.memoryUsage();
  const baseHeap = base.heapUsed + base.arrayBuffers;
  let peakHeap = 0;
  let peakRss = base.rss;
  const sample = (): void => {
    const m = process.memoryUsage();
    peakHeap = Math.max(peakHeap, m.heapUsed + m.arrayBuffers - baseHeap);
    peakRss = Math.max(peakRss, m.rss);
  };
  const timer = setInterval(sample, 5);
  counts.stat = 0;
  counts.dir = 0;
  const start = performance.now();
  let statsBeforeFirst = 0;
  let msToFirst = 0;
  let entries = 0;
  try {
    for await (const _ of open()) {
      if (entries++ === 0) {
        msToFirst = performance.now() - start;
        statsBeforeFirst = counts.stat;
        sample();
        if (!drain) break;
      }
    }
    const totalMs = performance.now() - start;
    sample();
    return {
      name,
      statsBeforeFirst,
      msToFirst,
      ...(drain ? { totalMs, totalStats: counts.stat, entries } : {}),
      peakHeapMiB: peakHeap / MiB,
      peakRssMiB: (peakRss - base.rss) / MiB,
    };
  } finally {
    clearInterval(timer);
  }
}

async function plant(root: string, n: number): Promise<string[]> {
  const folder = join(root, "sha256");
  await mkdir(folder, { recursive: true });
  const hashes: string[] = new Array(n);
  const encoder = new TextEncoder();
  for (let i = 0; i < n; i++) hashes[i] = sha256Hex(encoder.encode(`blob ${i}`));
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < n) {
      const i = next++;
      await writeFile(join(folder, hashes[i] as string), `blob ${i}`);
    }
  };
  await Promise.all(Array.from({ length: 64 }, worker));
  return hashes.sort();
}

const f = (n: number | undefined, d = 1): string => (n === undefined ? "-" : n.toFixed(d));

const root = await mkdtemp(join(os.tmpdir(), "list-memory-"));
let failed = false;
try {
  const sorted = await plant(root, count);
  const store = await openBlobStore(pathToFileURL(root).href);
  if (!store.list || !store.listEntries) throw new Error("file store lacks list or listEntries");
  const { list, listEntries } = store;
  installCounters();

  const runs: Run[] = [];
  runs.push(await measure("list", () => list.call(store), true));
  runs.push(await measure("listEntries", () => listEntries.call(store), true));
  const median = sorted[Math.floor(sorted.length / 2)] as string;
  runs.push(await measure("list after median", () => list.call(store, { after: median }), false));

  const header = [
    "run",
    "stats<first",
    "ms to first",
    "total ms",
    "total stats",
    "peak heap MiB",
    "peak rss MiB",
  ];
  const rows = runs.map((r) => [
    r.name,
    String(r.statsBeforeFirst),
    f(r.msToFirst),
    f(r.totalMs),
    r.totalStats === undefined ? "-" : String(r.totalStats),
    f(r.peakHeapMiB),
    f(r.peakRssMiB),
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] as string).length)),
  );
  const line = (cells: string[]): string =>
    cells.map((c, i) => c.padEnd(widths[i] as number)).join("  ");
  console.log(
    `file listing of ${count} blobs, node ${process.version} ${process.platform} ${process.arch}`,
  );
  console.log(`cpu: ${os.cpus()[0]?.model ?? "unknown"}`);
  console.log(line(header));
  for (const r of rows) console.log(line(r));
  console.log(
    JSON.stringify({
      count,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpu: os.cpus()[0]?.model ?? "unknown",
      runs,
    }),
  );

  const [listRun, entriesRun] = runs as [Run, Run];
  if ((listRun.totalStats ?? 0) > 0) {
    console.error("FAIL: list made stat calls");
    failed = true;
  }
  if (entriesRun.statsBeforeFirst > 1) {
    console.error("FAIL: listEntries made more than 1 stat before its first entry");
    failed = true;
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
