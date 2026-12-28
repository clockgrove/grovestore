import { StoreError } from "./blob-store-core.ts";
import { isMissingModule, installCommand, type SdkPackage } from "./sdk.ts";

export function credentialExpiry(
  expiresAt: Date | undefined,
  details: { store: string; operation: string; identity: string },
): number | undefined {
  if (expiresAt === undefined) return undefined;
  const expiry = expiresAt instanceof Date ? expiresAt.getTime() : Number.NaN;
  if (!Number.isFinite(expiry)) {
    throw new StoreError("credential_failed", "Credential expiresAt must be a valid Date", {
      details,
    });
  }
  return expiry;
}

/** Splits a stream into parts of partBytes, the last one holding the rest; a part is last only once the stream ended. */
export async function* uploadParts(stream: ReadableStream<Uint8Array>, partBytes: number) {
  const reader = stream.getReader();
  const held: Uint8Array[] = [];
  let heldBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      held.push(value);
      heldBytes += value.byteLength;
      while (heldBytes > partBytes) {
        const buffers: Uint8Array[] = [];
        let need = partBytes;
        while (need > 0) {
          const next = held[0] as Uint8Array;
          if (next.length <= need) {
            buffers.push(next);
            held.shift();
            need -= next.length;
          } else {
            buffers.push(next.subarray(0, need));
            held[0] = next.subarray(need);
            need = 0;
          }
        }
        heldBytes -= partBytes;
        yield { buffers, bytes: partBytes, last: false };
      }
    }
    yield { buffers: held, bytes: heldBytes, last: true };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Rejects a failed import of `peer` with how to install it. Each import has its own `.catch`, which tells bundlers that
 * the package is optional.
 */
export function missingPackage(scheme: "gs" | "vercel-blob", peer: SdkPackage) {
  return (cause: unknown): never => {
    if (!isMissingModule(cause)) throw cause;
    const { name, version } = peer;
    const install = installCommand([peer]);
    throw new StoreError(
      "unsupported",
      `A ${scheme} store needs ${name} ${version}; install it with: ${install}`,
      { details: { packages: [{ name, version }], install }, cause },
    );
  };
}
