---
name: grovestore-adapter
description: Write, register, test and debug a custom storage adapter for @clockgrove/grovestore, so openBlobStore can serve a backend that is not built in, such as SFTP, a database, an internal HTTP service, Redis or memory. Use this whenever someone implements StoreAdapter or StoreBackend, adds a new URI scheme to GroveStore, wraps or replaces a built-in adapter, or runs runStoreSuite and needs a conformance check to pass.
license: MIT
---

# Write a GroveStore adapter

An adapter is a `scheme` and an `open(uri, context)` that returns a backend: a few methods that move bytes. The store wraps the backend with hash checks, typed errors, streaming and `describe()`. So keep the backend thin and let `runStoreSuite` prove it.

GroveStore needs Node 26 or later and ESM. First check that a built-in does not already do the job. `s3` takes an `endpoint` for R2, and `https` reads any host with the `<base>/sha256/<hash>` layout.

## 1. Write the backend

`describe`, `get` and `has` are required. Add a method only when the backend can really do it, because its presence is how callers learn that the store offers it.

```ts
import { openBlobStore, runStoreSuite, StoreError } from "@clockgrove/grovestore";
import type { StoreAdapter } from "@clockgrove/grovestore";

const stores = new Map<string, Map<string, Uint8Array>>();

const memoryAdapter: StoreAdapter = {
  scheme: "memory",
  open(uri) {
    if (!uri.host) throw new StoreError("invalid_input", "Expected memory://<name>");
    const blobs = stores.get(uri.host) ?? new Map<string, Uint8Array>();
    stores.set(uri.host, blobs);
    return {
      describe: async () => ({ identity: "process", auth: "local" }),
      async get(hash) {
        const bytes = blobs.get(hash);
        if (!bytes) throw new StoreError("not_found", "The store has no blob with that hash");
        return bytes;
      },
      has: async (hash) => blobs.has(hash),
      async put(hash, bytes) {
        blobs.set(hash, bytes.slice());
      },
      async *list() {
        yield* [...blobs.keys()];
      },
      remove: async (hash) => blobs.delete(hash),
    };
  },
};

const store = await openBlobStore("memory://scratch", { adapters: [memoryAdapter] });
console.log(await store.has(await store.put(new Uint8Array([1])))); // true

const report = await runStoreSuite({
  adapter: memoryAdapter,
  uri: "memory://suite",
  place: async (hash, bytes) => {
    stores.get("suite")?.set(hash, bytes);
  },
});
const failed = report.checks.filter((check) => check.status === "failed");
console.log(failed.length, report.passed); // 0 true
```

| Method                                       | Contract                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `describe()`                                 | `identity` and `auth`. Never include a secret. Report `operations` only when you know them.            |
| `get(hash)`                                  | The bytes. Throw `not_found` when absent.                                                              |
| `has(hash)`                                  | `false` only when the blob is absent. Throw on a refusal or an outage, or callers take it for missing. |
| `put(hash, bytes)`                           | Store under `hash`. The same bytes again must succeed and change nothing.                              |
| `putStream(hash, source, { size })`          | Call `source()` for the body. See below.                                                               |
| `getStream(hash)`                            | A web stream. Throw `not_found` before returning it.                                                   |
| `list()`                                     | Hashes only. Page through all of them and skip other files.                                            |
| `listEntries()`, `removeIf(hash, condition)` | Hashes with write times, and a delete guarded by one. Add both or neither.                             |
| `remove(hash)`                               | `true` when removed, `false` when there was none.                                                      |
| `share(hash, { expiresInS })`                | A time-limited link; `not_found` when absent. Set `shareMaxExpiresInS` to the longest life.            |

`removeIf` takes one of two conditions. `{ notWrittenAfter }` keeps a blob with a later `modifiedAt` and returns `{ status: "kept", reason: "newer" }`. `{ unchangedSince }` keeps it as `"changed"` unless `modifiedAt`, `etag` and `generation` all equal the blob's current identity. An absent blob is `"missing"`. Make the check and the delete one atomic step where the backend can. Give each write a `generation` or `etag` if two writes can share a timestamp.

The store validates hashes, computes them on `put`, verifies every read and strips credentials from URIs. Do not repeat that work.

## 2. Stream when blobs can be large

Without `putStream` and `getStream` the store holds each whole blob in memory. When you add them:

- **Publish only after a clean end.** The body from `source()` errors with `hash_mismatch` at its end when the bytes are wrong. Write to a temporary key and move it into place, or use an upload that commits at the end and abort it on error. Bytes that appear under the key early are visible corruption.
- **Call `source()` again to restart a write.** For a caller's own stream the second call throws, because it cannot be replayed. Let that error through.
- **Pass errors along.** Use `pipeline` from `node:stream/promises` so a failure on one side closes the other.

## 3. Map errors to kinds

Callers branch on `kind`, so the mapping is part of the interface. Throw `StoreError(kind, message, { details, cause })`. Anything else becomes `unavailable`, which tells callers to retry.

| Backend says                    | Kind              |
| ------------------------------- | ----------------- |
| no such object                  | `not_found`       |
| no login, or a bad one          | `unauthenticated` |
| a lapsed token                  | `expired`         |
| logged in but refused           | `forbidden`       |
| a bad URI                       | `invalid_input`   |
| timeout, 5xx, connection failed | `unavailable`     |

Keep secrets and signed URLs out of `message` and `details`.

## 4. Ask for credentials and use the given fetch

- Need a secret? Call `await context.credential({ accepts: ["bearer"], operations: ["get", "has", "put"] })` in `open`. It returns the first answer from the caller's sources. Throw `unauthenticated` when it is `undefined`. Do not read environment variables or take secrets from the URI: the caller decides where secrets live.
- Speak HTTP? Use `context.fetch`, not the global, so tests and proxies can replace it.
- Need a vendor SDK? Import it inside `open`, so apps that never use the scheme never load it.

## 5. Prove it

Run `runStoreSuite` in the project's own tests, as above, against an empty store it may write to. It needs no test framework. Assert `report.passed`, and print the failed checks' `name` and `error` when it is false.

Read `report.skipped` as well, since a skipped check proves nothing. Pass `place`, which writes raw bytes under a hash past the store; without it the suite cannot plant wrong bytes to see them caught, and cannot seed a read-only store. Pass `credentialSources` or `fetch` when the adapter needs them.

If a check fails, fix the adapter:

| Failing check     | Usual cause                                                                |
| ----------------- | -------------------------------------------------------------------------- |
| `absent`          | `get` returned empty bytes or threw a plain error for a missing blob       |
| `round trip`      | empty blobs mishandled, or a second `put` of the same bytes fails          |
| `stream mismatch` | bytes were visible under the key before the stream ended                   |
| `list`            | names other than hashes, or only the first page                            |
| `describe`        | a method exists that `operations` reports as `unsupported`, or the reverse |

## Register it

Pass it per store with `openBlobStore(uri, { adapters: [myAdapter] })`, or once with `new StoreRegistry().registerAdapter(myAdapter)`. An adapter with a built-in's scheme replaces it.

The full type shapes are in the installed `dist/index.d.ts` and the [adapters page](https://github.com/clockgrove/grovestore/blob/main/docs/adapters.md#write-your-own-adapter).
