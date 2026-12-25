import type { StoreAdapter } from "../blob-store.ts";
import { azAdapter as adapter } from "../blob-store-az.ts";

// Keep the SDK transport types out of the public declaration graph.
export const azAdapter: StoreAdapter = adapter;
