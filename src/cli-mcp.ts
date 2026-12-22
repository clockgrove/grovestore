import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { USAGE, errorLine, openStore, quietPipes, redact } from "./cli-common.ts";
import { AGENT_SDK_PACKAGES, installCommand } from "./sdk.ts";

const READ_TOOLS = ["read_blob", "read_range", "check_blob", "list_blobs"];

function packageVersion(): string {
  return (createRequire(import.meta.url)("../package.json") as { version: string }).version;
}

/** The result as JSON text with credentials hidden everywhere except a share link, which is the output asked for. */
function resultText(result: Record<string, unknown>): string {
  if (typeof result.url !== "string") return redact(JSON.stringify(result));
  const [before = "", after = ""] = JSON.stringify({ ...result, url: "\u0000" }).split("\u0000");
  return `${redact(before)}${JSON.stringify(result.url).slice(1, -1)}${redact(after)}`;
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("not a positive integer");
  return n;
}

/** Serves the agent tools of one store over stdio; resolves to the exit code when the client closes. */
export async function runMcp(args: string[]): Promise<number> {
  quietPipes();
  let options: ReturnType<typeof parseOptions>;
  try {
    options = parseOptions(args);
  } catch {
    console.error(USAGE);
    return 2;
  }
  let mods: {
    McpServer: typeof import("@modelcontextprotocol/sdk/server/mcp.js").McpServer;
    StdioServerTransport: typeof import("@modelcontextprotocol/sdk/server/stdio.js").StdioServerTransport;
    storeTools: typeof import("./agent-tools.ts").storeTools;
  };
  try {
    const [{ McpServer }, { StdioServerTransport }, { storeTools }] = await Promise.all([
      import("@modelcontextprotocol/sdk/server/mcp.js"),
      import("@modelcontextprotocol/sdk/server/stdio.js"),
      import("./agent-tools.ts"),
    ]);
    mods = { McpServer, StdioServerTransport, storeTools };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    console.error(
      `grovestore: mcp needs the MCP SDK and zod: ${installCommand(AGENT_SDK_PACKAGES.mcp)}`,
    );
    return 1;
  }
  let store: Awaited<ReturnType<typeof openStore>>;
  try {
    store = await openStore(options.uri);
  } catch (error) {
    console.error(errorLine(error));
    return 1;
  }
  let tools: ReturnType<typeof mods.storeTools>;
  try {
    tools = mods.storeTools(store, {
      put: options.put,
      share: options.share,
      remove: options.remove,
      ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
      ...(options.maxShareExpiresInS === undefined
        ? {}
        : { maxShareExpiresInS: options.maxShareExpiresInS }),
    });
  } catch (error) {
    // A limit storeTools refuses, such as --max-output-bytes below 256.
    console.error(errorLine(error));
    return 2;
  }
  const server = new mods.McpServer({ name: "grovestore", version: packageVersion() });
  for (const t of tools) {
    server.registerTool(
      t.name,
      {
        description: t.description,
        inputSchema: t.input,
        annotations: READ_TOOLS.includes(t.name)
          ? { readOnlyHint: true }
          : t.name === "remove_blob"
            ? { destructiveHint: true }
            : {},
      },
      async (input: unknown, extra: { signal?: AbortSignal }) => {
        const result = await t.call(input, { signal: extra.signal });
        return {
          content: [{ type: "text" as const, text: resultText(result) }],
          ...("error" in result ? { isError: true } : {}),
        };
      },
    );
  }
  const transport = new mods.StdioServerTransport();
  const closed = new Promise<void>((resolve) => {
    transport.onclose = resolve;
  });
  process.stdin.once("end", () => void transport.close());
  try {
    await server.connect(transport);
    await closed;
  } catch (error) {
    console.error(errorLine(error));
    return 1;
  }
  return 0;
}

function parseOptions(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      "allow-put": { type: "boolean" },
      "allow-share": { type: "boolean" },
      "allow-remove": { type: "boolean" },
      "max-output-bytes": { type: "string" },
      "max-share-expires-in": { type: "string" },
    },
  });
  const [uri, ...extra] = positionals;
  if (!uri || extra.length > 0) throw new Error("usage");
  return {
    uri,
    put: values["allow-put"] === true,
    share: values["allow-share"] === true,
    remove: values["allow-remove"] === true,
    maxOutputBytes: positiveInteger(values["max-output-bytes"]),
    maxShareExpiresInS: positiveInteger(values["max-share-expires-in"]),
  };
}
