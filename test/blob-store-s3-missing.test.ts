import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { S3_SDK_PACKAGES, S3_SDK_VERSION } from "../src/blob-store-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const run = promisify(execFile);
const entry = pathToFileURL(resolve(import.meta.dirname, "../src/index.ts")).href;
const INSTALL =
  "npm install --save-exact @aws-sdk/client-s3@3.1194.0 @aws-sdk/lib-storage@3.1194.0 @aws-sdk/s3-request-presigner@3.1194.0";

const prelude = (missing: boolean) => `
import { registerHooks } from "node:module";
const resolved = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    resolved.push(specifier);
    if (${missing} && specifier.startsWith("@aws-sdk/")) {
      throw Object.assign(new Error("Cannot find package"), { code: "ERR_MODULE_NOT_FOUND" });
    }
    const result = nextResolve(specifier, context);
    resolved.push(result.url);
    return result;
  },
});
const sdkLoaded = () => resolved.some((name) => name.includes("@aws-sdk"));
const { openBlobStore } = await import(${JSON.stringify(entry)});
const credentialSources = [
  { name: "fixed", resolve: async () => ({ kind: "key", id: "AKIDEXAMPLE", secret: "secret" }) },
];
`;

async function child(script: string): Promise<unknown> {
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], {
    cwd: resolve(import.meta.dirname, ".."),
  });
  return JSON.parse(stdout);
}

test("the SDK version in the adapter is the pinned version of all three peers", async () => {
  const manifest = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
  assert.equal(S3_SDK_VERSION, "3.1194.0");
  assert.deepEqual(
    [...S3_SDK_PACKAGES],
    ["@aws-sdk/client-s3", "@aws-sdk/lib-storage", "@aws-sdk/s3-request-presigner"],
  );
  assert.deepEqual(manifest.peerDependencies, {
    "@aws-sdk/client-s3": S3_SDK_VERSION,
    "@aws-sdk/credential-provider-ini": "3.974.2",
    "@aws-sdk/credential-provider-node": "3.973.2",
    "@aws-sdk/lib-storage": S3_SDK_VERSION,
    "@aws-sdk/s3-request-presigner": S3_SDK_VERSION,
    "@azure/identity": "4.14.1",
    "@azure/storage-blob": "12.34.0",
    "google-auth-library": "11.4.1",
    "@google-cloud/storage": "9.1.0",
  });
});

test("the SDK is imported only when an s3 store is opened", async () => {
  const dir = await tempDir("s3-lazy-");
  try {
    const result = await child(`${prelude(false)}
const afterImport = sdkLoaded();
const store = await openBlobStore(${JSON.stringify(pathToFileURL(dir).href)});
const bytes = new TextEncoder().encode("hello");
const hash = await store.put(bytes);
const got = new TextDecoder().decode(await store.get(hash));
const afterFile = sdkLoaded();
const s3 = await openBlobStore("s3://bucket/p", { credentialSources });
console.log(JSON.stringify({
  afterImport, afterFile, got, scheme: s3.uri,
  afterS3: resolved.includes("@aws-sdk/client-s3"),
  libStorage: resolved.includes("@aws-sdk/lib-storage"),
  presigner: resolved.includes("@aws-sdk/s3-request-presigner"),
}));
`);
    assert.deepEqual(result, {
      afterImport: false,
      afterFile: false,
      got: "hello",
      scheme: "s3://bucket/p",
      afterS3: true,
      libStorage: true,
      presigner: true,
    });
  } finally {
    await cleanup(dir);
  }
});

test("a missing SDK is refused with the packages, version and install command", async () => {
  const result = (await child(`${prelude(true)}
let error;
try {
  await openBlobStore("s3://bucket/p", { credentialSources });
} catch (caught) {
  error = { kind: caught.kind, message: caught.message, details: caught.details };
}
console.log(JSON.stringify({ error }));
`)) as { error: { kind: string; message: string; details: unknown } };
  assert.deepEqual(result.error, {
    kind: "unsupported",
    message: `An s3 store needs @aws-sdk/client-s3, @aws-sdk/lib-storage and @aws-sdk/s3-request-presigner 3.1194.0; install them with: ${INSTALL}`,
    details: {
      packages: [
        { name: "@aws-sdk/client-s3", version: "3.1194.0" },
        { name: "@aws-sdk/lib-storage", version: "3.1194.0" },
        { name: "@aws-sdk/s3-request-presigner", version: "3.1194.0" },
      ],
      install: INSTALL,
    },
  });
});
