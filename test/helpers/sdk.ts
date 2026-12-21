import { SDK_PACKAGES } from "../../src/index.ts";

const packages = Object.values(SDK_PACKAGES).flatMap(({ base, ...credentials }) => [
  ...base,
  ...Object.values(credentials),
]);

export const sdkPeers = Object.fromEntries(packages.map(({ name, version }) => [name, version]));
