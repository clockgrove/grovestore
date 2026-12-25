import type { StoreAdapter } from "../blob-store.ts";
import { gsAdapter as adapter } from "../blob-store-gs.ts";

// Keep the SDK transport types out of the public declaration graph.
export const gsAdapter: StoreAdapter = adapter;
