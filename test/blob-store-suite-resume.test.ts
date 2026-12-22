import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { StoreAdapter, StoreBackend, StoreEntry } from "../src/blob-store.ts";
import { fileAdapter } from "../src/blob-store-file.ts";
import { runStoreSuite } from "../src/blob-store-suite.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

type Variant = "resumes" | "reversed" | "plain";

function adapterFor(variant: Variant): StoreAdapter {
  return {
    scheme: fileAdapter.scheme,
    async open(uri, context) {
      const backend = await fileAdapter.open(uri, context);
      const wrapped: StoreBackend = { ...backend };
      if (variant === "plain") {
        delete wrapped.resumesList;
        return wrapped;
      }
      wrapped.resumesList = true;
      const { list, listEntries } = backend;
      if (variant === "resumes") {
        const onward = <T>(items: T[], hashOf: (item: T) => string, after?: string) =>
          items.filter((item) => after === undefined || hashOf(item) > after);
        wrapped.list = async function* (options) {
          const all: string[] = [];
          for await (const hash of list?.call(backend, {}) ?? []) all.push(hash);
          yield* onward(all.sort(), (hash) => hash, options?.after);
        };
        wrapped.listEntries = async function* (options) {
          const all: StoreEntry[] = [];
          for await (const entry of listEntries?.call(backend, {}) ?? []) all.push(entry);
          all.sort((a, b) => (a.hash < b.hash ? -1 : 1));
          yield* onward(all, (entry) => entry.hash, options?.after);
        };
      } else {
        wrapped.list = async function* () {
          const all: string[] = [];
          for await (const hash of list?.call(backend, {}) ?? []) all.push(hash);
          yield* all.sort().reverse();
        };
        delete wrapped.listEntries;
      }
      return wrapped;
    },
  };
}

async function statusFor(variant: Variant) {
  const dir = await tempDir("suite-resume");
  try {
    const report = await runStoreSuite({
      adapter: adapterFor(variant),
      uri: pathToFileURL(dir).href,
    });
    return report.checks.find((c) => c.name === "resume list")?.status;
  } finally {
    await cleanup(dir);
  }
}

test("resume list passes an adapter that resumes in ascending order", async () => {
  assert.equal(await statusFor("resumes"), "passed");
});

test("resume list fails an adapter that claims to resume but yields out of order", async () => {
  assert.equal(await statusFor("reversed"), "failed");
});

test("resume list is skipped for an adapter that does not resume", async () => {
  assert.equal(await statusFor("plain"), "skipped");
});
