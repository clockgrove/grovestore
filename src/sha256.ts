import { createHash } from "node:crypto";

/** Hex SHA-256 digest of bytes or UTF-8 text. */
export const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");
