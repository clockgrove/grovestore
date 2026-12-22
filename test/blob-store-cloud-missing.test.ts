import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

const providers = [
  { scheme: "az", uri: "az://account/container", name: "@azure/storage-blob", version: "^12.34.0" },
  { scheme: "gs", uri: "gs://my-bucket", name: "@google-cloud/storage", version: "^9.1.0" },
  {
    scheme: "vercel-blob",
    uri: "vercel-blob://abc123/media",
    name: "@vercel/blob",
    version: "^3.0.1",
  },
];

for (const { scheme, uri, name, version } of providers) {
  test(`${scheme} loads only its own SDK on open and reports its exact install command when missing`, async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { registerHooks } from "node:module";
      const vendors = ${JSON.stringify(providers.map((p) => p.name))};
      const resolved = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (vendors.includes(specifier)) {
            resolved.push(specifier);
            throw Object.assign(new Error("Cannot find package"), {code:"ERR_MODULE_NOT_FOUND"});
          }
          return nextResolve(specifier, context);
        }
      });
      const {openBlobStore, StoreError} = await import("./src/index.ts");
      await openBlobStore("https://example.org/media");
      const before = [...resolved];
      try {
        await openBlobStore(${JSON.stringify(uri)});
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        console.log(JSON.stringify({before, resolved, kind:error.kind, details:error.details, message:error.message}));
      }
    `,
      ],
      { cwd: new URL("../", import.meta.url) },
    );
    const result = JSON.parse(stdout);
    assert.deepEqual(result.before, []);
    assert.deepEqual(result.resolved, [name]);
    assert.equal(result.kind, "unsupported");
    const install = `npm install ${name}@${version}`;
    assert.deepEqual(result.details, { packages: [{ name, version }], install });
    assert.ok(result.message.includes(install));
  });
}
