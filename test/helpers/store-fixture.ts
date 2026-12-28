import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import type { BlobStore, CredentialAnswer } from "../../src/blob-store.ts";

export function googleAccount() {
  return {
    kind: "serviceAccount" as const,
    projectId: "gs-tests",
    clientEmail: "test@example.invalid",
    privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString(),
  };
}

export const googleSource = (answer: CredentialAnswer) => ({
  name: "gs",
  async resolve() {
    return answer;
  },
});

// Keep expected hashes independent of the store's digest helper.
export const expectedHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function uploadBytes(length: number, seed = 1) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed * 7 + (i >> 8)) % 251;
  return out;
}

export async function pausedToken(
  store: BlobStore,
  path: string,
  partSize: number,
  signal: AbortSignal,
) {
  let token = "";
  await assert.rejects(
    store.putFile(path, {
      partSize,
      signal,
      onResumeToken: (value) => {
        token = value;
      },
    }),
    /paused/,
  );
  return token;
}
