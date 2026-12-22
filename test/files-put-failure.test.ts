import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  memoryAdapter,
  openBlobStore,
  openFiles,
  type StoreAdapter,
  type StoreBackend,
} from "../src/core.ts";
import type { RecordStore } from "../src/blob-store-core.ts";

const all = async <T>(items: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
};

type Mode = "off" | "throw" | "abort";

/** The entry write of a put fails (or is aborted) and lands a moment later anyway. */
function lateEntries() {
  const state = {
    mode: "off" as Mode,
    controller: new AbortController(),
    landing: Promise.resolve(),
  };
  const adapter: StoreAdapter = {
    scheme: memoryAdapter.scheme,
    async open(uri, context) {
      const backend = await memoryAdapter.open(uri, context);
      const records = backend.records as RecordStore;
      const wrapped = new Proxy(records, {
        get(target, name) {
          const member = Reflect.get(target, name);
          if (typeof member !== "function") return member;
          if (name !== "put") return member.bind(target);
          return (key: string, body: Uint8Array) => {
            if (state.mode === "off" || !/^(names|unnamed)\//.test(key))
              return target.put(key, body);
            state.landing = new Promise<void>((resolve) => setTimeout(resolve, 20)).then(() =>
              target.put(key, body),
            );
            if (state.mode === "abort") {
              state.controller.abort();
              return new Promise(() => {});
            }
            return Promise.reject(new Error("entry write failed"));
          };
        },
      });
      return new Proxy(backend, {
        get(target, name, receiver) {
          return name === "records" ? wrapped : Reflect.get(target, name, receiver);
        },
      }) as StoreBackend;
    },
  };
  return { adapter, state };
}

for (const mode of ["throw", "abort"] as const) {
  describe(`a put whose entry write ${mode === "throw" ? "fails" : "is aborted"}`, () => {
    for (const name of ["docs/report", undefined]) {
      it(`keeps its marker, and a sweep keeps the file when the write lands (${name ?? "unnamed"})`, async () => {
        const { adapter, state } = lateEntries();
        const store = await openBlobStore("memory:", { adapters: [adapter] });
        const files = openFiles(store);
        state.mode = mode;
        await assert.rejects(
          files.put("late bytes", {
            ...(name === undefined ? {} : { name }),
            signal: state.controller.signal,
          }),
        );
        state.mode = "off";
        const hash = await store.put("late bytes");

        const refs = await all(files.withHash(hash));
        assert.equal(refs.length, 1);

        await state.landing;
        const entry = await files.get((refs[0] as { id: string }).id);
        assert.equal(entry.hash, hash);

        const findings = await all(files.sweep({ delete: true, keepWrittenWithinMs: 0 }));
        assert.deepEqual(
          findings.filter((finding) => finding.kind === "unused"),
          [],
        );
        assert.equal(await store.has(hash), true);
        assert.equal((await all(files.withHash(hash))).length, 1);
      });
    }
  });
}
