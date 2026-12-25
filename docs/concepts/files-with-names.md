# Files with names

A hash names bytes. When you also need a name, a content type, metadata or an expiry for a saved file, open the store with `openFiles`. Every save is an entry with its own `id`, so one entry is one save and the blob under it is stored once:

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);

const first = await files.put("hello", {
  name: "notes/a.txt",
  contentType: "text/plain",
  metadata: { author: "ana" },
  expiresAt: new Date(Date.now() + 3_600_000),
});
const second = await files.put("hello", { name: "notes/a.txt" });

console.log(first.hash === second.hash); // true
console.log(first.id === second.id); // false
console.log((await Array.fromAsync(files.byName("notes/a.txt"))).length); // 2
console.log((await files.get(first.id)).metadata?.author); // ana
```

- Saving a name again adds an entry; it never replaces one. Identical content is stored once, with an entry per save.
- `get` takes an id and refuses a name. Lookups by name, prefix, pattern and hash stream every match page by page and never pick one: each returns an async iterable, reading up to 8 entries at a time and yielding them in order, so stopping early stops the requests. `byName` lists newest first.
- A pattern is a glob over the parts of a name: `*` matches any run of characters within one part and `?` one character within one part, neither crossing a `/`; a part that is exactly `**` matches any number of parts, including none, so `runs/**/*.md` finds `runs/a.md` and `runs/1/a.md` while `runs/*.md` does not find `runs/1/a.md`.
- `latest(name)` is the only call that chooses.
- `replaces` removes the old entry only once the new one is stored. A crash leaves the old entry, the new one or both, never neither.
- `remove(id)` removes one entry and `removeName(name)` every entry of a name. Neither deletes the file. `erase(id)` also deletes the file, but keeps a recent one (see [Erase a file](erase-a-file.md)).
- Calling `remove`, `erase` or `removeName` again after an interruption finishes the work (see [Layout](#layout), `metadata/removing/`). A failed `put` leaves a marker with no entry, and so does a `remove`, `erase` or `removeName` that stops after deleting the entry: its marker and its `metadata/removing/` record stay until the call is repeated. Such a marker keeps its file from sweeps and from `erase`, and the file still shows in `withHash`, until a `checkMarkers` sweep removes it (see [Expiry and sweeping](expiry-and-sweeping.md)).

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("a", { name: "logs/2024/app.txt" });
await files.put("b", { name: "logs/2025/app.txt" });
await files.put("c", { name: "logs/2025/db.txt" });

console.log((await Array.fromAsync(files.find({ prefix: "logs/2025/" }))).length); // 2
console.log((await Array.fromAsync(files.find({ pattern: "logs/*/app.txt" }))).length); // 2
console.log((await Array.fromAsync(files.find({ pattern: "logs/????/db.txt" }))).length); // 1
```

## Do not use `latest` to pick a save you need

Several writers may save under one name at once, and "latest" is by write time to the millisecond, as each machine's clock reads it. When you need a particular save, keep its `id` and `get` it. Do not use `latest` to coordinate writers: two saves in the same millisecond, or on clocks that disagree, can come out in either order. `byName` lists every save so that you choose.

## Layout

Files add records under `metadata/`, beside the blobs under `sha256/`:

- `metadata/names/<encoded name>/@/<tid>`: one entry per save, each its own object, never rewritten. The `<tid>` sorts newest first.
- `metadata/hashes/<hash>/<expiry>/<id>`: an empty marker per entry. It is written after the file and before the entry, so a crash between the two leaves at worst a marker with no entry and never an entry whose file is missing. A `put` whose entry write fails or is aborted keeps its marker, because the write may still land. A default sweep reads listings only and counts a marker with no expiry as a live entry, so a marker with no entry is never reported: it keeps its file from every sweep and from `erase`, and the file still shows in `withHash`, until a sweep with `checkMarkers: true` removes it (see [Expiry and sweeping](expiry-and-sweeping.md)). A marker with an expiry lets its file go once that expiry passes.
- `metadata/removing/<entry key>`: a short record that `remove`, `erase`, `removeName` and `put` with `replaces` write before they delete the entry and its marker, and delete last. It outlives the marker, so a removal that stopped half way can be finished: call `remove`, `erase` or `removeName` again with the same id or name, and the marker goes and, for `erase`, the file goes where no other entry uses it.

A store used only by hash is unchanged. A backend keeps records through its optional `records` member (see [Adapters](../reference/files-with-names.md)); `memory`, `file`, `s3`, `az`, `gs`, `r2` and a private `vercel-blob` store have it; `https` and a public `vercel-blob` store do not. Without it, `openFiles` calls fail `unsupported`.
