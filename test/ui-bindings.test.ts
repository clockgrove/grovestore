import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { get } from "svelte/store";
import { effectScope, watch } from "vue";
import { openBlobStore, openFiles, serveStore } from "../src/index.ts";
import { createFileClient } from "../src/browser.ts";
import { useFileListing as reactListing, useFileTransfer as reactTransfer } from "../src/react.ts";
import { fileListing, fileTransfer } from "../src/svelte.ts";
import { UI_PACKAGES } from "../src/sdk.ts";
import { useFileListing as vueListing, useFileTransfer as vueTransfer } from "../src/vue.ts";
import { bundleEntry } from "./helpers/bundle.ts";

let counter = 0;

async function setup() {
  const handler = serveStore(openFiles(await openBlobStore(`memory://ui-${counter++}`)), {
    basePath: "/files",
    reuseStored: true,
    authorize: () => true,
  });
  return createFileClient({
    baseUrl: "http://localhost/files",
    fetch: (input, init) => handler(new Request(input, init)),
  });
}

const bytes = new TextEncoder().encode("hello ui bindings");
const sha = createHash("sha256").update(bytes).digest("hex");
const file = () => new File([bytes], "a.txt", { type: "text/plain" });

describe("react", () => {
  it("renders idle transfer and loading listing on the server", async () => {
    const client = await setup();
    function Probe() {
      const { state } = reactTransfer(client);
      const listing = reactListing(client, { prefix: "" });
      return createElement(
        "p",
        null,
        `${state.status}|${listing.entries.length}|${listing.loading}`,
      );
    }
    assert.match(renderToString(createElement(Probe)), /idle\|0\|false/);
  });
});

describe("vue", () => {
  it("tracks an upload and the listing, then stops with the scope", async () => {
    const client = await setup();
    const scope = effectScope();
    const { transfer, listing } = scope.run(() => ({
      transfer: vueTransfer(client),
      listing: vueListing(client),
    })) as { transfer: ReturnType<typeof vueTransfer>; listing: ReturnType<typeof vueListing> };
    const seen = new Set<string>();
    scope.run(() => watch(transfer.state, (state) => seen.add(state.status), { flush: "sync" }));
    const result = await transfer.upload(file());
    assert.ok(result);
    for (const status of ["hashing", "uploading", "done"]) assert.ok(seen.has(status), status);
    assert.equal(transfer.state.value.upload?.hash, sha);
    await listing.refresh();
    assert.deepEqual(
      listing.state.value.entries.map((entry) => entry.name),
      ["a.txt"],
    );
    scope.stop();
    transfer.reset();
    assert.equal(transfer.state.value.status, "done");
    assert.ok(!seen.has("idle"));
  });
});

describe("svelte", () => {
  it("exposes transfer and listing as stores", async () => {
    const client = await setup();
    const transfer = fileTransfer(client);
    const statuses: string[] = [];
    const stop = transfer.subscribe((state) => statuses.push(state.status));
    await transfer.upload(file());
    for (const status of ["hashing", "uploading", "done"]) assert.ok(statuses.includes(status));
    assert.equal(get(transfer).upload?.hash, sha);
    stop();
    const count = statuses.length;
    transfer.reset();
    assert.equal(statuses.length, count);

    const listing = fileListing(client);
    assert.deepEqual(get(listing).entries, []);
    await listing.refresh();
    assert.deepEqual(
      get(listing).entries.map((entry) => entry.name),
      ["a.txt"],
    );
  });
});

describe("packaging", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

  it("keeps the framework out of the core and each wrapper to its own", async () => {
    // Bundled for a browser as an app would: a `node:` import fails the build, and a package
    // other than the wrapper's own framework would be bundled or left external.
    for (const [entry, external] of [
      ["src/browser.ts", []],
      ["src/browser-state.ts", []],
      ["src/react.ts", ["react"]],
      ["src/vue.ts", ["vue"]],
      ["src/svelte.ts", ["svelte/store"]],
    ] as const) {
      const { externals, packages } = await bundleEntry(entry, [...external]);
      assert.deepEqual(externals, external, `${entry} imports`);
      assert.deepEqual(packages, [], `${entry} bundles`);
    }
  });

  it("declares optional peers and entry points", () => {
    const manifest = JSON.parse(read("../package.json")) as {
      devDependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      peerDependenciesMeta: Record<string, { optional?: boolean }>;
      exports: Record<string, unknown>;
    };
    for (const [framework, [pkg]] of Object.entries(UI_PACKAGES)) {
      assert.ok(pkg);
      assert.equal(manifest.peerDependencies[framework], `^${manifest.devDependencies[framework]}`);
      assert.equal(manifest.peerDependencies[framework], pkg.version);
      assert.equal(manifest.peerDependenciesMeta[framework]?.optional, true);
    }
    for (const entry of ["./browser", "./react", "./vue", "./svelte"]) {
      assert.ok(entry in manifest.exports, entry);
    }
  });
});
