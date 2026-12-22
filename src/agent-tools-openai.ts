import type { FunctionTool } from "@openai/agents";
import { tool } from "@openai/agents";
import { z } from "zod";
import type { StoreToolsOptions } from "./agent-tools.ts";
import { storeTools } from "./agent-tools.ts";
import type { BlobStore, ReadonlyBlobStore } from "./blob-store-core.ts";

export type { StoreToolsOptions } from "./agent-tools.ts";

/** Turns an open store into OpenAI Agents SDK function tools; spread the result into new Agent({ ... }). */
export function openAIAgentsTools(
  store: BlobStore | ReadonlyBlobStore,
  options: StoreToolsOptions = {},
): { tools: FunctionTool[] } {
  const tools = storeTools(store, options).map((t) => {
    const { $schema: _, ...schema } = z.toJSONSchema(z.object(t.input));
    return tool({
      name: t.name,
      description: t.description,
      // Non-strict tools take JSON Schema; the store tool validates its own input.
      parameters: { ...schema, additionalProperties: true } as unknown as {
        type: "object";
        properties: Record<string, never>;
        required: never[];
        additionalProperties: true;
      },
      strict: false,
      needsApproval: t.approval,
      execute: async (input, _context, details) =>
        JSON.stringify(await t.call(input, { signal: details?.signal })),
    }) as unknown as FunctionTool;
  });
  return { tools };
}
