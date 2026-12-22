import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import * as core from "../src/core.ts";
import { openBlobStore, parseHash, StoreError } from "../src/index.ts";
import { tempDir } from "./helpers/fixture.ts";

const bytes = new TextEncoder().encode("parse me");
const digest = createHash("sha256").update(bytes).digest();
const hex = digest.toString("hex");
const base64 = digest.toString("base64");

test("parseHash reads every accepted form to lowercase hex", () => {
  assert.equal(parseHash(hex), hex);
  assert.equal(parseHash(hex.toUpperCase()), hex);
  assert.equal(parseHash(`sha256:${hex}`), hex);
  assert.equal(parseHash(`sha256:${hex.toUpperCase()}`), hex);
  assert.equal(parseHash(`SHA256:${hex.toUpperCase()}`), hex);
  assert.equal(parseHash(`sha256-${base64}`), hex);
  assert.equal(parseHash(`SHA256-${base64}`), hex);
});

test("a store accepts what parseHash returns", async () => {
  const dir = await tempDir("parse-hash");
  try {
    const store = await openBlobStore(pathToFileURL(dir).href);
    assert.equal(await store.put(bytes), hex);
    assert.deepEqual(await store.get(parseHash(`sha256:${hex.toUpperCase()}`)), bytes);
    assert.deepEqual(await store.get(parseHash(`sha256-${base64}`)), bytes);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("parseHash fails invalid_input on anything else", () => {
  const url = base64.replaceAll("+", "-").replaceAll("/", "_");
  // The last character before `=` carries 2 unused bits; setting one keeps the bytes but not the canonical text.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = alphabet.indexOf(base64.at(-2) ?? "");
  const loose = `${base64.slice(0, -2)}${alphabet[last + 1]}=`;
  const bad: unknown[] = [
    "",
    ` ${hex}`,
    `${hex}\n`,
    hex.slice(1),
    `${hex}0`,
    `g${hex.slice(1)}`,
    `sha1:${hex}`,
    `sha512:${hex}`,
    `sha256:${hex.slice(1)}`,
    `sha256: ${hex}`,
    `sha256-${base64.slice(0, -1)}`,
    `sha256-${url}`,
    `sha256-${base64}=`,
    `sha256-${hex}`,
    `sha256-${base64.slice(0, 20)}=`,
    `sha256-${loose}`,
    `md5-${base64}`,
    undefined,
    null,
    42,
    {},
  ];
  for (const input of bad) {
    assert.throws(
      () => parseHash(input as string),
      (error: unknown) =>
        error instanceof StoreError &&
        error.kind === "invalid_input" &&
        error.details?.hash === input,
      String(input),
    );
  }
});

test("the core entry exports parseHash", () => {
  assert.equal(core.parseHash, parseHash);
});
