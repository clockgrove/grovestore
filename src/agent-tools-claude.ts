import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { storeTools } from "./agent-tools.ts";
import type { StoreToolName, StoreToolsOptions } from "./agent-tools.ts";
import type { BlobStore, ReadonlyBlobStore } from "./blob-store-core.ts";

export type { StoreToolsOptions } from "./agent-tools.ts";

const SERVER = "grovestore";
const READ_TOOLS: StoreToolName[] = ["read_blob", "read_range", "check_blob", "list_blobs"];

/** Turns an open store into Claude Agent SDK tools on an in-process MCP server named "grovestore"; spread the result into query()'s options. */
export function claudeAgentTools(
  store: BlobStore | ReadonlyBlobStore,
  options: StoreToolsOptions = {},
): { mcpServers: { grovestore: McpSdkServerConfigWithInstance }; allowedTools: string[] } {
  const defs = storeTools(store, options);
  const grovestore = createSdkMcpServer({
    name: SERVER,
    tools: defs.map((t) =>
      tool(
        t.name,
        t.description,
        t.input,
        async (args, extra) => {
          const result = await t.call(args, {
            signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
          });
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            ...("error" in result ? { isError: true } : {}),
          };
        },
        {
          annotations: READ_TOOLS.includes(t.name)
            ? { readOnlyHint: true }
            : t.name === "remove_blob"
              ? { destructiveHint: true }
              : {},
        },
      ),
    ),
  });
  return {
    mcpServers: { grovestore },
    allowedTools: defs.filter((t) => !t.approval).map((t) => `mcp__${SERVER}__${t.name}`),
  };
}
