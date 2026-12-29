// Runs the tests: `pnpm test` the unit tests, `pnpm test:integration` the integration tests and `pnpm test:all` both.
// Files named after any of them run instead of the set. Other arguments go to `node --test`, before the files,
// since Node ignores an option that comes after one.
import { spawnSync } from "node:child_process";

const SETS = {
  unit: ["--test-concurrency=4", "test/**/!(*.integration).test.ts"],
  integration: ["test/**/*.integration.test.ts"],
  all: ["test/**/*.test.ts"],
};

/** The arguments of `node --test` for a set and what follows the command. */
export function testArgs(set: keyof typeof SETS, given: string[]): string[] {
  const isFile = (arg: string) => !arg.startsWith("-") && /\.[cm]?[jt]s$/.test(arg);
  const files = given.filter(isFile);
  const options = given.filter((arg) => !isFile(arg));
  const defaults = SETS[set].filter((arg) => files.length === 0 || !isFile(arg));
  const glob = defaults.filter(isFile);
  return [...defaults.filter((arg) => !isFile(arg)), ...options, ...glob, ...files];
}

if (import.meta.main) {
  const [set, ...given] = process.argv.slice(2);
  if (set !== "unit" && set !== "integration" && set !== "all")
    throw new Error("Name a set first: unit, integration or all");
  const result = spawnSync(process.execPath, ["--test", ...testArgs(set, given)], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
