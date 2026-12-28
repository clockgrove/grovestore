import { StoreError } from "./blob-store-core.ts";

/** Validate before exposing the page, even to a caller that stops at the first match. */
export function continuation(
  more: boolean | undefined,
  next: string | undefined,
  previous: string | undefined,
  details: { store: string; identity?: string; operation?: string },
): string | undefined {
  if (!more) return undefined;
  if (typeof next !== "string" || next === "" || next === previous)
    throw new StoreError("unavailable", `The listing from ${details.store} cannot continue`, {
      details: { operation: "list", ...details, reason: "cursor" },
    });
  return next;
}
