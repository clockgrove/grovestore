import { SDK_PACKAGES } from "../../src/index.ts";
import { AGENT_SDK_PACKAGES } from "../../src/sdk.ts";

const packages = [
  ...Object.values(SDK_PACKAGES).flatMap(({ base, ...credentials }) => [
    ...base,
    ...Object.values(credentials),
  ]),
  ...Object.values(AGENT_SDK_PACKAGES).flat(),
];

export const sdkPeers = Object.fromEntries(packages.map(({ name, version }) => [name, version]));
