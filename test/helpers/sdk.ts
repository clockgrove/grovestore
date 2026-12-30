import { SDK_PACKAGES } from "../../src/index.ts";
import { MCP_PACKAGES } from "../../src/sdk.ts";

const packages = [
  ...Object.values(SDK_PACKAGES).flatMap(({ base, ...credentials }) => [
    ...base,
    ...Object.values(credentials),
  ]),
  ...MCP_PACKAGES,
];

export const sdkPeers = Object.fromEntries(packages.map(({ name, version }) => [name, version]));
