/** Optional peers for each adapter, with extra packages selected by credential kind. */
export const SDK_PACKAGES = {
  s3: {
    base: [
      { name: "@aws-sdk/client-s3", version: "^3.1194.0" },
      { name: "@aws-sdk/lib-storage", version: "^3.1194.0" },
      { name: "@aws-sdk/s3-request-presigner", version: "^3.1194.0" },
    ],
    profile: { name: "@aws-sdk/credential-provider-ini", version: "^3.974.2" },
    identity: { name: "@aws-sdk/credential-provider-node", version: "^3.973.2" },
  },
  az: {
    base: [{ name: "@azure/storage-blob", version: "^12.34.0" }],
    identity: { name: "@azure/identity", version: "^4.14.1" },
  },
  gs: {
    base: [{ name: "@google-cloud/storage", version: "^9.1.0" }],
    identity: { name: "google-auth-library", version: "^11.4.1" },
  },
  "vercel-blob": { base: [{ name: "@vercel/blob", version: "^3.0.1" }] },
} as const;

/** Optional peers for each agent SDK entry point. */
export const AGENT_SDK_PACKAGES = {
  "ai-sdk": [
    { name: "ai", version: "^7.1.16" },
    { name: "zod", version: "^4.6.7" },
  ],
  "openai-agents": [
    { name: "@openai/agents", version: "^0.24.0" },
    { name: "zod", version: "^4.6.7" },
  ],
  "claude-agent-sdk": [
    { name: "@anthropic-ai/claude-agent-sdk", version: "^0.3.353" },
    { name: "zod", version: "^4.6.7" },
  ],
  mcp: [
    { name: "@modelcontextprotocol/sdk", version: "^1.32.3" },
    { name: "zod", version: "^4.6.7" },
  ],
} as const;

/** Optional peers for each UI framework entry point. */
export const UI_PACKAGES = {
  react: [{ name: "react", version: "^19.3.1" }],
  vue: [{ name: "vue", version: "^3.5.48" }],
  svelte: [{ name: "svelte", version: "^5.63.0" }],
} as const;

export interface SdkPackage {
  name: string;
  version: string;
}

export function installCommand(packages: readonly SdkPackage[]) {
  return `npm install ${packages.map(({ name, version }) => `${name}@${version}`).join(" ")}`;
}

export function isMissingModule(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}
