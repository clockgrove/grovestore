import type { ToolSet } from "ai";
import { tool } from "ai";
import { z } from "zod";
import { storeTools } from "./agent-tools.ts";
import type { StoreToolsOptions } from "./agent-tools.ts";
import type { BlobStore, ReadonlyBlobStore } from "./blob-store-core.ts";

export type { StoreToolsOptions } from "./agent-tools.ts";

/** Turns an open store into Vercel AI SDK tools; spread the result into generateText, streamText or a ToolLoopAgent's settings. */
export function aiSdkTools(
  store: BlobStore | ReadonlyBlobStore,
  options: StoreToolsOptions = {},
): {
  tools: ToolSet;
  toolApproval: Record<string, "user-approval" | "not-applicable">;
} {
  const tools: ToolSet = {};
  const toolApproval: Record<string, "user-approval" | "not-applicable"> = {};
  for (const t of storeTools(store, options)) {
    tools[t.name] = tool({
      description: t.description,
      inputSchema: z.object(t.input),
      execute: (input, { abortSignal }) => t.call(input, { signal: abortSignal }),
    });
    toolApproval[t.name] = t.approval ? "user-approval" : "not-applicable";
  }
  return { tools, toolApproval };
}
