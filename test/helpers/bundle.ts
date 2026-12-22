import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const root = fileURLToPath(new URL("../..", import.meta.url));

export const define = {
  "process.env.NODE_ENV": '"production"',
  __VUE_OPTIONS_API__: "true",
  __VUE_PROD_DEVTOOLS__: "false",
  __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false",
};

/**
 * Bundle one entry point for a browser, minified, as an app would. The build fails when the
 * entry reaches a `node:` module. `externals` are the imports left to the app; `packages` are
 * the inputs bundled from node_modules.
 */
export async function bundleEntry(
  entry: string,
  external: string[] = [],
): Promise<{ bytes: Uint8Array; externals: string[]; packages: string[] }> {
  const out = await build({
    entryPoints: [join(root, entry)],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "browser",
    write: false,
    external,
    define,
    metafile: true,
    logLevel: "silent",
  });
  const output = Object.values(out.metafile.outputs)[0];
  return {
    bytes: out.outputFiles?.[0]?.contents ?? new Uint8Array(),
    externals: [
      ...new Set((output?.imports ?? []).filter((i) => i.external).map((i) => i.path)),
    ].sort(),
    packages: Object.keys(out.metafile.inputs).filter((p) => p.includes("node_modules")),
  };
}
