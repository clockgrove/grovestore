# Expiry and sweeping

An expired entry stays readable until a sweep removes it. `sweep` reports by default and deletes only with `delete: true`. It finds entries past their `expiresAt` and files no entry uses. It keeps files written within the last day (`keepWrittenWithinMs`) and the hashes in `keep`.

> **Warning:** a file used only by hash, stored with plain `store.put` and referenced by your own records, has no entry. A sweep reports it unused, and a `delete` sweep removes it unless its hash is in `keep`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);
const byHashOnly = await store.put("referenced by my own record");
const entry = await files.put("short lived", {
  name: "tmp/x",
  expiresAt: new Date(Date.now() - 1000),
});

const found = [];
for await (const finding of files.sweep({ keep: new Set([byHashOnly]), keepWrittenWithinMs: 0 })) {
  found.push(finding);
}
console.log(found.map((finding) => finding.kind).join()); // expired,unused
console.log((await files.get(entry.id)).name); // tmp/x

for await (const _ of files.sweep({ delete: true, keep: new Set([byHashOnly]) })) {
}
console.log((await Array.fromAsync(files.withHash(entry.hash))).length); // 0
```

An expired entry's file is reported unused too once no live entry holds it and it is older than `keepWrittenWithinMs`.

A `put` whose entry write failed, or a removal that stopped after deleting the entry and was not called again, can leave a marker with no entry, which keeps its file. Pass `checkMarkers: true` to find them: for each marker that has no expiry or an unexpired one, and whose id is older than `keepWrittenWithinMs`, the sweep reads its entry and, when there is none, reports `{ kind: "orphan" }` and with `delete: true` removes the marker. It does not remove a `metadata/removing/` record; calling the removal again does. The file is then reported unused in the same pass if nothing else uses it. `checkMarkers` is off by default because it costs one entry read per unexpired marker older than `keepWrittenWithinMs`, about one read per entry in the store on a full sweep, on top of the listings. Only markers older than `keepWrittenWithinMs` are checked, so a write still landing is not mistaken for an orphan; do not use `keepWrittenWithinMs: 0` with it while writes may be in flight.

To run a big sweep in parallel, give each worker a hash range with `from` and `before` (hex prefixes are fine). To resume one that stopped, pass `after`, the hash of the last finding you handled.
