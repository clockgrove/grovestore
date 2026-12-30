import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { runMcp } from "../src/cli-mcp.ts";
import { openBlobStore, StoreError } from "../src/index.ts";
import { AGENT_SDK_PACKAGES, installCommand, SDK_PACKAGES } from "../src/sdk.ts";
import { sdkPeers } from "./helpers/sdk.ts";

test("optional SDK ranges start at the tested versions", async () => {
  const manifest = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
  assert.deepEqual(manifest.peerDependencies, sdkPeers);
  for (const [name, version] of Object.entries(sdkPeers)) {
    assert.equal(version, `^${manifest.devDependencies[name]}`);
  }
});

function failImport(name: string, error: Error) {
  return registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier === name &&
        context.parentURL?.startsWith(new URL("../src/", import.meta.url).href)
      )
        throw error;
      return next(specifier, context);
    },
  });
}

const { az, gs, s3, "vercel-blob": vercel } = SDK_PACKAGES;
for (const [uri, packages] of [
  ["az://account/container", az.base],
  ["gs://my-bucket", gs.base],
  ["s3://bucket/p", s3.base],
  ["vercel-blob://abc123/media", vercel.base],
  ["az://account/container", [az.identity]],
  ["gs://my-bucket", [gs.identity]],
  ["s3://bucket/p", [s3.identity]],
  ["s3://bucket/p", [s3.profile]],
] as const) {
  const name = packages[0].name;
  const answer =
    name === s3.profile.name
      ? ({ kind: "profile", profile: "media" } as const)
      : ({ kind: "identity" } as const);
  const open = () =>
    openBlobStore(uri, { credentialSources: [{ name: "test", resolve: async () => answer }] });
  test(`adapter gives install advice for missing ${name}`, async (t) => {
    const cause = Object.assign(new Error("absent"), { code: "MODULE_NOT_FOUND" });
    const hooks = failImport(name, cause);
    t.after(() => hooks.deregister());
    await assert.rejects(open(), (error) => {
      assert.ok(error instanceof StoreError);
      assert.equal(error.kind, "unsupported");
      const install = installCommand(packages);
      assert.deepEqual(error.details, { packages, install });
      assert.ok(error.message.includes(install));
      return true;
    });
  });

  test(`adapter preserves a loading failure in ${name}`, async (t) => {
    const cause = new Error("initialization failed");
    const hooks = failImport(name, cause);
    t.after(() => hooks.deregister());
    await assert.rejects(open(), {
      kind: "unavailable",
      message: "The store failed: initialization failed",
      cause,
    });
  });
}

const mcp = "@modelcontextprotocol/sdk/server/mcp.js";
test("MCP gives install advice for a missing CommonJS module", async (t) => {
  const hooks = failImport(mcp, Object.assign(new Error("absent"), { code: "MODULE_NOT_FOUND" }));
  t.after(() => hooks.deregister());
  const output = t.mock.method(console, "error", () => {});
  assert.equal(await runMcp(["file:///store"]), 1);
  assert.deepEqual(
    output.mock.calls.map((call) => call.arguments),
    [[`grovestore: mcp needs the MCP SDK and zod: ${installCommand(AGENT_SDK_PACKAGES.mcp)}`]],
  );
});

test("MCP preserves a loading failure", async (t) => {
  const cause = Object.assign(new Error("invalid export"), {
    code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
  });
  const hooks = failImport(mcp, cause);
  t.after(() => hooks.deregister());
  await assert.rejects(runMcp(["file:///store"]), (error) => error === cause);
});
