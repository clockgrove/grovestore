import type { StoreAdapter } from "../blob-store.ts";
import { vercelBlobAdapter as adapter } from "../blob-store-vercel.ts";

// Keep the SDK transport types out of the public declaration graph.
export const vercelBlobAdapter: StoreAdapter = adapter;
