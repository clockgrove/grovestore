# Cancellation and timeouts

Every store method takes a trailing `{ signal }` option. Aborting the signal rejects the call with `signal.reason`, exactly as given: a `DOMException` named `AbortError` by default, one named `TimeoutError` for `AbortSignal.timeout(ms)`. An abort is never a `StoreError`, and every store failure still is, so `isStoreError(error)` or `error === signal.reason` tells them apart. Aborting also ends a `list` or `listEntries` iteration and errors a `getStream` stream with the reason.

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL(await mkdtemp(join(tmpdir(), "blobs-"))).href);

const controller = new AbortController();
const upload = store.put("hello", { signal: controller.signal });
controller.abort();
try {
  await upload;
} catch (error) {
  console.log(isStoreError(error)); // false
  console.log(error === controller.signal.reason); // true
  console.log((error as Error).name); // AbortError
}

try {
  await store.get("0".repeat(64), { signal: AbortSignal.timeout(5000) });
} catch (error) {
  console.log(isStoreError(error) ? error.kind : "aborted"); // not_found
}
```

An aborted `put`, `putStream` or `putFile` leaves nothing under the key and no temporary file, and no unfinished multipart upload on `s3` or `gs`; an aborted `getFile` leaves the target path untouched. If the store had already committed the write when the abort landed, the call resolves with the hash. Finding that out and cleaning up gets about one second after the abort; a write that has not settled by then rejects with the abort's reason, so a server that stopped answering cannot hold the aborted call open.

A request that sends and receives no bytes for `idleTimeoutMs` fails `unavailable` with `details.timeoutMs`. It applies with or without a signal, on `s3`, `az`, `gs` and `https`, and defaults to `DEFAULT_IDLE_TIMEOUT_MS` (30 000). Set it with `openBlobStore(uri, { idleTimeoutMs })` or `new StoreRegistry({ idleTimeoutMs })`; it is a positive finite number. A transfer that keeps moving bytes is never cut off, however long it takes, and the time you spend not reading a stream does not count. The SDKs do not retry an idle timeout, so the call fails within that time plus connection setup. For a deadline on the whole call, pass `AbortSignal.timeout(ms)`.
