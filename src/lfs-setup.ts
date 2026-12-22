import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type CredentialSource, openBlobStore, StoreError } from "./blob-store.ts";

const run = promisify(execFile);

const AGENT = "grovestore";
const SECTION = `lfs.customtransfer.${AGENT}`;
const STANDALONE = "lfs.standalonetransferagent";

async function git(...args: string[]): Promise<string> {
  try {
    return (await run("git", args)).stdout;
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    throw new Error(stderr?.trim() || message);
  }
}

async function localValues(key: string): Promise<string[]> {
  await git("rev-parse", "--git-dir");
  try {
    const { stdout } = await run("git", ["config", "--local", "--null", "--get-all", key]);
    return stdout.split("\0").slice(0, -1);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return []; // not set
    throw error;
  }
}

const hasSecretPlace = (url: URL) => url.username !== "" || url.password !== "";

/** Fails on a URI the store would refuse, a missing SDK, or anywhere a secret could sit, since the
 * URI goes to Git config. Stops before any credential is read or request is sent. */
async function checkUri(uri: string): Promise<void> {
  const refuse = () =>
    new StoreError(
      "invalid_input",
      "The store URI is saved in Git config, so it takes no username, password, token or fragment",
    );
  if (URL.canParse(uri)) {
    const url = new URL(uri);
    if (hasSecretPlace(url) || url.hash !== "") throw refuse();
    if (url.protocol !== "s3:" && url.search !== "") throw refuse();
    for (const value of url.searchParams.values()) {
      if (!URL.canParse(value)) continue;
      const inner = new URL(value);
      if (hasSecretPlace(inner) || inner.search !== "" || inner.hash !== "") throw refuse();
    }
  }
  const asked = new StoreError("credential_failed", "not asked during setup");
  const stop: CredentialSource = {
    name: "setup",
    resolve: async () => {
      throw asked;
    },
  };
  try {
    await openBlobStore(uri, { credentialSources: [stop] });
  } catch (error) {
    if (error !== asked) throw error;
  }
}

// Git LFS hands the arguments to `sh`, on Windows too.
const shellQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** Points this clone's Git LFS at the store; returns the settings written, one per line. */
export async function setUpLfs(uri: string, script: string): Promise<string[]> {
  await checkUri(uri);
  const other = (await localValues(STANDALONE)).find((value) => value !== AGENT);
  if (other !== undefined) {
    throw new Error(`${STANDALONE} is already ${other} in this clone; unset it first`);
  }
  const settings = [
    [`${SECTION}.path`, process.execPath],
    [`${SECTION}.args`, [script, "lfs", "agent", uri].map(shellQuote).join(" ")],
    [STANDALONE, AGENT],
  ] as const;
  for (const [key, value] of settings) {
    await git("config", "--local", "--replace-all", key, value);
  }
  return settings.map(([key, value]) => `${key}=${value}`);
}

/** Removes what `setUpLfs` wrote and nothing else; returns the settings removed. */
export async function removeLfs(): Promise<string[]> {
  const removed: string[] = [];
  for (const key of [STANDALONE, `${SECTION}.path`, `${SECTION}.args`]) {
    const values = await localValues(key);
    if (values.length === 0 || (key === STANDALONE && values.some((v) => v !== AGENT))) continue;
    await git("config", "--local", "--unset-all", key);
    removed.push(key);
  }
  return removed;
}

/** The words of a saved command line, read back the way `shellQuote` wrote them. */
function savedWords(line: string): string[] | undefined {
  const words: string[] = [];
  const word = /'((?:[^']|'\\'')*)'/y;
  for (let at = 0; at < line.length; at = word.lastIndex + 1) {
    word.lastIndex = at;
    const match = word.exec(line);
    if (!match || (word.lastIndex < line.length && line[word.lastIndex] !== " ")) return undefined;
    words.push((match[1] ?? "").replaceAll("'\\''", "'"));
  }
  return words;
}

/** Writes this clone's settings again for the Node and script running now, keeping its store. */
export async function repairLfs(script: string): Promise<string[]> {
  const [args] = await localValues(`${SECTION}.args`);
  if (args === undefined) {
    throw new Error("this clone has no GroveStore settings; run grovestore lfs setup <store-uri>");
  }
  const words = savedWords(args);
  const [, lfs, agent, uri] = words ?? [];
  if (words?.length !== 4 || lfs !== "lfs" || agent !== "agent" || uri === undefined) {
    throw new Error(
      "the saved command line is not one grovestore lfs setup wrote; run grovestore lfs setup <store-uri>",
    );
  }
  return setUpLfs(uri, script);
}

const normal = (path: string) => path.replaceAll("\\", "/").toLowerCase();

/** Names the version manager whose per-version folder holds one of the paths, if any. */
export function versionManagerOf(
  paths: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const under = (variable: string, below = "") => {
    const base = normal(env[variable] ?? "").replace(/\/+$/, "");
    return base === "" ? undefined : `${base}/${below}`;
  };
  const managers: [string, (string | undefined)[], string[]][] = [
    [
      "nvm",
      [under("NVM_DIR", "versions/"), under("NVM_HOME"), under("NVM_SYMLINK")],
      ["/.nvm/versions/"],
    ],
    ["fnm", [under("FNM_DIR")], ["/fnm_multishells/", "/fnm/node-versions/"]],
    [
      "Volta",
      [under("VOLTA_HOME", "tools/image/")],
      ["/.volta/tools/image/", "/volta/tools/image/"],
    ],
  ];
  for (const path of paths.map(normal)) {
    for (const [name, prefixes, parts] of managers) {
      if (
        prefixes.some((prefix) => prefix !== undefined && path.startsWith(prefix)) ||
        parts.some((part) => path.includes(part))
      ) {
        return name;
      }
    }
  }
  return undefined;
}
