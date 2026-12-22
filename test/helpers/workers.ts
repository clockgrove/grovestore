import { posix } from "node:path";
import { packTarball, tarFiles } from "./pack.ts";

export const PACKAGE_DIR = "node_modules/@clockgrove/grovestore";

export type Graph = {
  entry: string;
  modules: Map<string, string>;
  nodeSpecifiers: Set<string>;
  missing: string[];
};

let packed: Promise<Map<string, Buffer>> | undefined;

/** Packs once per test file; the tarball is kept in memory, so later calls ignore `dir`. */
function packedFiles(dir: string): Promise<Map<string, Buffer>> {
  packed ??= packTarball(dir).then(
    (tarball) => new Map(tarFiles(tarball).map((f) => [f.name, f.body])),
  );
  return packed;
}

/** Packs the package and walks the static relative imports of each entry through the packed
 * JavaScript. With no entries it resolves the Workers entry as Wrangler does
 * (`exports["."].workerd.default`). */
export async function packedWorkersGraph(dir: string, entries?: string[]): Promise<Graph> {
  const files = await packedFiles(dir);
  let roots = entries;
  if (!roots) {
    const manifest = JSON.parse(files.get("package/package.json")?.toString("utf8") ?? "") as {
      exports: { ".": { workerd: { default: string } } };
    };
    roots = [manifest.exports["."].workerd.default];
  }
  const pending = roots.map((root) => posix.normalize(root));
  const graph: Graph = {
    entry: pending[0] ?? "",
    modules: new Map(),
    nodeSpecifiers: new Set(),
    missing: [],
  };
  const importPattern =
    /(?:\bimport|\bexport)\s*(?:[^'"();]*?\sfrom\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (let path = pending.pop(); path; path = pending.pop()) {
    if (graph.modules.has(path)) continue;
    const body = files.get(`package/${path}`);
    if (!body) {
      graph.missing.push(path);
      continue;
    }
    const source = body.toString("utf8");
    graph.modules.set(path, source);
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2] ?? "";
      if (specifier.startsWith(".")) pending.push(posix.join(posix.dirname(path), specifier));
      else graph.nodeSpecifiers.add(specifier);
    }
  }
  return graph;
}
