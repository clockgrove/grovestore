# Concepts

The ideas behind GroveStore, each explained once. For exact signatures see the [API reference](reference.md); for task-sized examples see [Recipes](recipes.md).

## Blobs and hashes

A blob is a run of bytes. Its key is its hash: the lowercase SHA-256 hex of the bytes, 64 characters. Three things follow:

- The same bytes are always the same blob. Storing them twice returns the same hash and stores nothing new.
- A blob never changes. New content is a new blob with a new hash.
- A reader can check what it got. GroveStore does this on every read (see [Integrity](#integrity)).

Every method that takes a hash refuses one that is not 64 lowercase hex characters with `invalid_input`, before any I/O.

Other tools often write a hash as `sha256:<hex>`. [`parseHash`](reference.md#parsehash) reads those forms and returns the 64-character form the store takes.

## Stores and URIs

A store is a place that holds blobs. You open one by URI, and the URI's scheme picks the adapter that serves it:

| URI                                                                        | Store                          |
| -------------------------------------------------------------------------- | ------------------------------ |
| `file:///srv/media`                                                        | a local folder                 |
| `memory:`                                                                  | the process's memory           |
| `https://cdn.example.com/media`                                            | a web host, read only          |
| `az://account/container/media`                                             | an Azure container and prefix  |
| `gs://my-bucket/media`                                                     | a GCS bucket and prefix        |
| `vercel-blob://store_id/media`                                             | a Vercel Blob store and prefix |
| `s3://my-bucket/media?region=us-east-1`                                    | an AWS S3 bucket and prefix    |
| `s3://my-bucket/media?endpoint=https://<account>.r2.cloudflarestorage.com` | a Cloudflare R2 bucket         |

Each store keeps a blob at `<base>/sha256/<hash>`, so one layout serves every built-in adapter. A scheme with no adapter fails `unknown_scheme`, and the error lists the schemes that are available.

```ts
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("https://cdn.example.com/media");
console.log(store.uri); // https://cdn.example.com/media

try {
  await openBlobStore("nowhere://my-bucket/media");
} catch (error) {
  console.log((error as Error).message); // No store adapter serves "nowhere"; available schemes: az, file, gs, https, memory, s3, vercel-blob
}
```

`openBlobStore` builds a fresh set of adapters on each call. To open many stores with the same adapters and credential sources, build one `StoreRegistry` and call its `open` ([reference](reference.md#storeregistry)).

## Operations

Every store has the same methods. Which of them work depends on the store.

- **Always present:** `describe`, `blob`, `readonly`, `put`, `get`, `has`, `stat`, `putStream`, `getStream`, `putFile` and `getFile`. On a store that takes no writes (`https`), the write methods fail `unsupported`.
- **Present only when the adapter offers them:** `getRangeUnverified`, `list`, `remove`, `share` and `uploadLink`. Check before you call: `if (store.list) { ... }`. Every built-in adapter offers `getRangeUnverified`; a custom adapter offers it by implementing `getRange`. The `s3`, `az` and `gs` adapters offer `share`; `file`, `memory` and `https` do not.
- **Short forms:** `put` takes a string, bytes, an `ArrayBuffer`, a `Blob` or a stream; `store.blob(hash)` reads a blob as `bytes()`, `text()`, `json()`, `blob()`, `stream()` or `file(path)`. `store.readonly()` gives a view that has no write methods, for code that should only read ([reference](reference.md#readonlyblobstore)).

## Integrity

GroveStore hashes every read and compares the result with the hash you asked for. On a difference you get `hash_mismatch` with `details.hash` (asked for) and `details.actual` (what came back). A damaged file, a tampering server or a faulty adapter never hands you wrong bytes.

- `get` and `getFile` fail and return nothing. `getFile` writes to a temporary file beside the target and moves it into place only after the hash checks out, so the target path is untouched on failure. `put` of a stream keeps its bytes in a temporary file while it hashes them; on failure or abort it leaves nothing under a key and no temporary file. `store.blob(hash).text()` and `.json()` check the hash first, then fail `invalid_input` when the bytes are not UTF-8 text or JSON.
- `getStream` hands out every chunk but the last, then errors `hash_mismatch` instead of ending. Treat a stream's bytes as good only once it ends cleanly.
- `getRangeUnverified` is the one read that is not checked: a part of a blob cannot be compared with the hash of the whole. Its bytes are as good as the store that sent them. To be sure of them, read the whole blob with `get`, `getStream` or `getFile`.
- When a `getFile` body breaks part-way and the store offers range reads, `getFile` asks for the rest from the byte it has and keeps writing the same temporary file. It still hashes every byte, so the file appears only when the whole blob matches.
- Writes are checked too. `putStream` takes the hash and size up front and fails `hash_mismatch` if the bytes differ, leaving nothing under the key.

## A hash is not permission

Anyone who can reach a store and knows a hash can read that blob, and `has` tells them whether it is there. Hashes leak through logs, links and URLs, and anyone who has a copy of a file can work out its hash. So check your own record of who owns a blob before you read, share or report it, and never accept a hash from a user as proof of access.

When tenants must not learn about each other, give each one a prefix: `s3://my-bucket/tenants/a` and `s3://my-bucket/tenants/b` are separate stores. The same file is then stored once per tenant.

## Blob references

A blob reference is a small JSON object that lets one tool or agent hand a blob to another. For example: `{"hash":"sha256:<64 lowercase hex>","size":1234,"contentType":"image/png","store":"s3://my-bucket/media?region=us-east-1"}`.

| Field         | Holds                                                                              |
| ------------- | ---------------------------------------------------------------------------------- |
| `hash`        | The blob's hash, written `sha256:<hex>` with 64 lowercase hex characters.          |
| `size`        | The byte count, a non-negative safe integer.                                       |
| `contentType` | A media type. The store keeps none, so the sender supplies it from its own record. |
| `store`       | The URI of the store that holds the blob: the sender's `store.uri`.                |

All four fields are required. A receiver ignores fields it does not know.

A reference never carries a credential. GroveStore already drops a username and password from `store.uri`; do not put a key, token, signed query or share link in any field. Each side opens the store with its own [credential sources](#credential-sources).

A reference grants nothing (see [A hash is not permission](#a-hash-is-not-permission)). The receiver decides which stores it may open and checks `store` against that list before opening it. It reads `hash` with [`parseHash`](reference.md#parsehash), and it checks the size it gets against `size`.

For the steps on both sides, see [Pass a blob between tools](recipes.md#pass-a-blob-between-tools).

## Files with names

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
- `remove(id)` removes one entry and `removeName(name)` every entry of a name. Neither deletes the file. `erase(id)` also deletes the file, but keeps a recent one (see [Erase a file](#erase-a-file)).
- Calling `remove`, `erase` or `removeName` again after an interruption finishes the work (see [Layout](#layout), `metadata/removing/`). A failed `put` leaves a marker with no entry, and so does a `remove`, `erase` or `removeName` that stops after deleting the entry: its marker and its `metadata/removing/` record stay until the call is repeated. Such a marker keeps its file from sweeps and from `erase`, and the file still shows in `withHash`, until a `checkMarkers` sweep removes it (see [Expiry and sweeping](#expiry-and-sweeping)).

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

### Bring in files already in the bucket

`files.importOriginals({ prefix })` makes an entry, named after its key, for each object already in the store's bucket, container or folder, without uploading it again. Keys count from the root of the bucket, not from the store's prefix. Keys under the store's own areas (`sha256/`, `metadata/`, parts and temporary files) are never brought in, and the originals are never changed or removed. Each original is read once to hash it and then copied inside the store to the blob under its hash; if it changed between the read and the copy, it is reported `changed` and no entry names it. The call can report what it would do first (`dryRun`), runs several originals at once with flat memory, and a rerun after an interruption skips the finished ones. `file`, `s3`, `az` and `gs` offer it. Walk-through: [Bring in a bucket's files by name](recipes.md#bring-in-a-buckets-files-by-name); options and findings: [Files with names](reference.md#files-with-names).

### Erase a file

`erase` keeps a file written in the last day unless you tell it otherwise. It always removes the entry, but deletes the file only when no other entry uses it and the file was not written within `keepWrittenWithinMs` (default 86 400 000, one day). To erase at once, pass `keepWrittenWithinMs: 0`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);

const entry = await files.put("fresh", { name: "tmp/a.txt" });
console.log((await files.erase(entry.id)).fileDeleted); // false

const other = await files.put("gone", { name: "tmp/b.txt" });
console.log((await files.erase(other.id, { keepWrittenWithinMs: 0 })).fileDeleted); // true
console.log(await store.has(other.hash)); // false
```

The delay is there so that a concurrent `put` of the same file cannot lose it: the put may have stored the file but not yet its entry, and a delete in that gap would leave an entry without a file. Use `0` only when no write of the same file can be in flight. Calling `erase` again after an interruption finishes the work. To remove every readable copy, including versions, soft delete and links, see [Erase a file for good](erasure.md).

### Do not use `latest` to pick a save you need

Several writers may save under one name at once, and "latest" is by write time to the millisecond, as each machine's clock reads it. When you need a particular save, keep its `id` and `get` it. Do not use `latest` to coordinate writers: two saves in the same millisecond, or on clocks that disagree, can come out in either order. `byName` lists every save so that you choose.

### Layout

Files add records under `metadata/`, beside the blobs under `sha256/`:

- `metadata/names/<encoded name>/@/<tid>`: one entry per save, each its own object, never rewritten. The `<tid>` sorts newest first.
- `metadata/hashes/<hash>/<expiry>/<id>`: an empty marker per entry. It is written after the file and before the entry, so a crash between the two leaves at worst a marker with no entry and never an entry whose file is missing. A `put` whose entry write fails or is aborted keeps its marker, because the write may still land. A default sweep reads listings only and counts a marker with no expiry as a live entry, so a marker with no entry is never reported: it keeps its file from every sweep and from `erase`, and the file still shows in `withHash`, until a sweep with `checkMarkers: true` removes it (see [Expiry and sweeping](#expiry-and-sweeping)). A marker with an expiry lets its file go once that expiry passes.
- `metadata/removing/<entry key>`: a short record that `remove`, `erase`, `removeName` and `put` with `replaces` write before they delete the entry and its marker, and delete last. It outlives the marker, so a removal that stopped half way can be finished: call `remove`, `erase` or `removeName` again with the same id or name, and the marker goes and, for `erase`, the file goes where no other entry uses it.

A store used only by hash is unchanged. A backend keeps records through its optional `records` member (see [Adapters](reference.md#files-with-names)); `memory`, `file`, `s3`, `az`, `gs`, `r2` and a private `vercel-blob` store have it; `https` and a public `vercel-blob` store do not. Without it, `openFiles` calls fail `unsupported`.

### Limits on names

Names are case-sensitive on every platform. A name is refused with `invalid_input` when it is empty, has an empty part (`a//b`, a leading or trailing `/`), has a `.` or `..` part (which would climb out), or holds a NUL or an unpaired surrogate.

Length is counted in the encoded form: the lowercase ASCII letters, digits, `.`, `_` and `-` count one each, and every other byte of the UTF-8 form counts three. Each part between slashes may be up to 240 and the whole name up to 900.

The encoding keeps names that Windows treats as equal or reserved apart: `a` and `a.` are different names, as are `con` and `nul` and every other device name, so a store folder reads back the same on every platform.

On `s3`, `az`, `gs` and `r2` a key is at most 1024 bytes (950 characters on `vercel-blob`, so put 950 for 1024 below), and the longest key a save writes is its marker: the store's prefix, `metadata/`, then 109 characters plus the encoded name (110 or more with an expiry past the year 5188). So on those stores a name may be at most 1024 − 109 − the length of `<prefix>/metadata/` characters long: 898 on `s3://bucket/pre/fix`, while with no prefix or one of up to 5 characters the general 900 is the lower limit. A store with a long prefix lowers the limit by as much, so keep prefixes short.

The `file` adapter limits a name by the platform's longest path: 4095 bytes on Linux, 1023 on macOS and 32758 on Windows. From that it subtracts the length of the store folder's `<folder>/metadata/` path and 6 for the hash fan-out (`hashes/ab/cd/`). So a name may be at most the platform's longest path − 116 − the length of `<folder>/metadata` characters long: on macOS that is 898 less the folder path's length, always below 900, and on Linux it is below 900 only for a folder path longer than 3070 bytes. macOS also counts the folder's path with its links followed, so there the longer of the two applies: a folder under `/var` is really under `/private/var`, 8 longer. A record is first written as a 41-character temporary file beside its last part, so a name whose last part is shorter than 41 characters may be that much shorter again. `memory` has no limit beyond 900.

`put` refuses a name that does not fit with `invalid_input` and `details.reason` `too_long`, before it stores the file, so a refused name leaves nothing in the store. The message and `details.maxLength` give how long the encoded name may be in that store (on `file`, for a name with that last part); for a part that is too long, `details.maxPartLength` is 240.

### What each call costs

Requests per call, where a page is up to 1000 keys:

| Call             | Requests                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `get`            | 1                                                                                                     |
| `latest`         | 2: one listing, one read                                                                              |
| `withHash`       | 1 listing per page                                                                                    |
| `byName`, `find` | 1 listing per page, plus 1 read per match                                                             |
| `remove`         | 5: one read, one write, three deletes                                                                 |
| `erase`          | 5 as `remove`, plus 1 listing and 1 conditional delete (kept if written within `keepWrittenWithinMs`) |
| `put`            | the blob put and 2 writes (and `remove`'s 5 with `replaces`)                                          |
| `sweep`          | listings only: about (blobs + markers) / 1000 list requests, plus one delete per removal              |

One import costs, per original:

- a listing request per 1000 keys, shared by those keys;
- one record read, or two for a key already finished (the import record and its entry);
- one full read of its bytes, which is the download or egress, to hash them;
- one copy inside the store, with no upload, billed as a write or copy request: on `s3` a HEAD as well, and over 5 GiB a multipart copy of one request per GiB plus two to start and complete it, on `az` the copy and two property writes, on `gs` a metadata read;
- three small record writes: the marker, the import record and the entry.

Each file is held twice, the original and the blob under `sha256/`, until you remove the originals, plus the small records. A dry run costs the listing and the record reads only.

`find` by prefix or pattern lists everything under the literal prefix before the first wildcard, so give it a long one. When the last part of that prefix could begin a device name (`a`, `co`, `lpt1`), it is two listings, one for each encoded form. A store of 10 million entries and files takes about 20,000 list requests per full sweep.

On a `file` store a listing is a walk of folders, not a request: the markers fan out as `metadata/hashes/<2 hex>/<2 hex>/<hash>/`, so a page reads folders of at most 256 names plus one folder per hash it passes, and a sweep holds no more than one page and those folders in memory. Its time grows with the number of hashes, one folder read each: about 0.2 ms per hash on a local disk, so about 3 minutes per million. A name with many entries is one folder, read whole for each page of `byName` or `latest` on it.

Use a database instead when you need queries other than by name, prefix, pattern and hash, transactions across entries, frequent sweeps of very large stores, or a name that must be unique.

### Expiry and sweeping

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

## Two stores in step

`syncStores(source, target)` copies the blobs and named files that `target` lacks. A file the target already has by hash is skipped, so a second run plans nothing. Pass `dryRun: true` to see the plan first, and `mirror: true` to also remove what the source lacks. See [Keeping two stores in step](reference.md#keeping-two-stores-in-step).

```ts
import { openBlobStore, openFiles, syncStores } from "@clockgrove/grovestore";

const source = await openBlobStore("memory:");
const target = await openBlobStore("memory:");
await openFiles(source).put("hello", { name: "a.txt" });

const { plan } = await syncStores(source, target, { dryRun: true });
console.log(plan.copyFiles.length); // 1
console.log(plan.copyEntries.length); // 1

await syncStores(source, target);
const again = await syncStores(source, target, { dryRun: true });
console.log(again.plan.copyFiles.length + again.plan.copyEntries.length); // 0
```

### Compressed files

`put(source, { compress: true })` gzips the content and keeps the gzip only when it is strictly smaller; otherwise the content is stored as it is, with no `encoding` field (empty content never shrinks). Memory stays flat: a string, bytes or `Blob` is read twice, and a stream waits in a temporary file first, so a stream source fails `unsupported` where there is no file system, as `put` of a stream does.

A compressed entry describes the stored gzip and the original side by side: `hash` and `size` are the gzip blob's, and `encoding` (`"gzip"`), `originalHash` and `originalSize` are the original's. Markers, `withHash`, `sweep` and `erase` work on the stored (gzip) hash. `files.read(entry)` (or an id) returns a stream of the original bytes: it unpacks a gzip entry and fails `hash_mismatch` at the end when the bytes do not match `originalHash` and `originalSize`, and it reads a plain entry through `getStream`.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));

const text = "grove ".repeat(1000);
const entry = await files.put(text, { name: "notes/long.txt", compress: true });
console.log(entry.encoding); // gzip
console.log(entry.size < entry.originalSize!); // true
console.log((await new Response(await files.read(entry)).text()) === text); // true

const small = await files.put("hi", { name: "notes/small.txt", compress: true });
console.log(small.encoding); // undefined
console.log(await new Response(await files.read(small)).text()); // hi
```

What a compressed file means elsewhere:

- **Ranges.** `getRangeUnverified(entry.hash, …)` returns bytes of the gzip, not of the original, and there is no range read of the original. Store content you need ranges of without `compress`.
- **Share links.** `share(entry.hash, …)` links to the gzip bytes as stored. The link sends no `Content-Encoding`, so the reader receives gzip data. Give it a `fileName` ending `.gz` and `contentType: "application/gzip"`, or store without `compress` the files you share.
- **Other tools that read the bucket.** The object under the gzip's hash holds gzip data (`gunzip` restores it) and its key is the hash of the gzip. Only the entry record under `metadata/` knows the original's hash and size. Plain `get`, `getStream` and `getFile` of `entry.hash` give gzip bytes; use `files.read` for the original.

### ZIP archives

`files.zip(items)` returns a stream of one ZIP. An item is a name (the newest entry of that name, unpacked), `{ name, path? }`, or `{ hash, path? }`, whose `path` in the archive defaults to the hash and which works without records. One blob is open at a time, entries are deflated, ZIP64 is used when needed, and memory grows only with a small directory record per entry. A name with no entry errors the stream `not_found`.

`files.unzip(source, options?)` stores each file of a ZIP and resolves the entries in archive order. It needs random access, so pass a `Blob`; on Node `openAsBlob(path)` from `node:fs` keeps memory flat. Before anything is stored it checks the whole directory and every name, and it counts bytes as they unpack. A refusal is `invalid_input` with `details.reason`:

| `details.reason`   | When                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------- |
| `climbs`           | a path that is absolute, has a drive letter, a backslash, NUL, or an empty, `.` or `..` part |
| `too_many_entries` | more entries than `maxEntries` (default 10000), folder entries included                      |
| `too_large`        | declared or unpacked bytes past `maxBytes` (default 1 GiB, 1073741824)                       |
| `corrupt`          | a damaged archive, or a file that unpacks to more than its declared size                     |
| `crc`              | a file whose checksum does not match                                                         |

Encrypted entries and methods other than stored and deflate fail `unsupported`. Directory entries are skipped. Files stored before a failure found while unpacking (`too_large`, `corrupt`, `crc`) stay. Each file is stored from a stream, so `unzip` needs a file system.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("one", { name: "docs/a.txt" });
await files.put("two", { name: "docs/b.txt" });

const archive = await new Response(files.zip(["docs/a.txt", "docs/b.txt"])).blob();

const back = openFiles(await openBlobStore("memory:"));
const entries = await back.unzip(archive, { prefix: "restored/" });
console.log(entries.map((entry) => entry.name).join()); // restored/docs/a.txt,restored/docs/b.txt

try {
  await back.unzip(archive, { maxEntries: 1 });
} catch (error) {
  console.log((error as { details: { reason: string } }).details.reason); // too_many_entries
}
```

## Streaming and memory

| Method               | Takes or gives                                          | Memory                          |
| -------------------- | ------------------------------------------------------- | ------------------------------- |
| `put`                | a `Uint8Array`, returns its hash                        | the whole blob                  |
| `get`                | a hash, returns a `Uint8Array`                          | the whole blob                  |
| `putFile`            | a file path, returns its hash                           | flat on writable built-ins      |
| `getFile`            | a hash and a target path                                | flat on all built-ins           |
| `putStream`          | a hash, a web `ReadableStream` and its size             | flat on writable built-ins      |
| `getStream`          | a hash, returns a web `ReadableStream`                  | flat on all built-ins           |
| `getRangeUnverified` | a hash and a byte range, returns a web `ReadableStream` | flat on all built-ins           |
| `files.read`         | an entry or id, returns the original bytes as a stream  | flat on all built-ins           |
| `files.zip`          | names or hashes, returns one ZIP as a stream            | flat; one blob open             |
| `files.unzip`        | a `Blob` holding a ZIP, stores each file                | flat given a file-backed `Blob` |

`file`, `memory`, `az`, `gs` and `s3` stream reads and writes natively, and `https` streams reads. An adapter without its own `putStream` or `getStream` holds a whole blob in memory while the store streams it.

`putStream` needs the hash before the bytes arrive. Use it when the hash is already known, such as a client that sends it with an upload. When it is not, use `putFile` (it hashes the file first) or `put`. A stream you pass to `putStream` is read once.

### Limiting get size

`get` holds the whole blob in memory. Set `maxGetBytes` on `openBlobStore(uri, { maxGetBytes })` or `new StoreRegistry({ maxGetBytes })` to refuse a larger blob: `get` fails `unsupported` with `details.operation`, `details.hash` and `details.maxGetBytes`, and stops reading once more than that many bytes have arrived. `getStream`, `getFile` and `getRangeUnverified` are not limited. For a host you do not fully trust, see [Reading from a host you do not fully trust](adapters.md#reading-from-a-host-you-do-not-fully-trust).

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-limit-"));
const store = await openBlobStore(pathToFileURL(dir).href, { maxGetBytes: 4 });
const hash = await store.put(new Uint8Array(10));
try {
  await store.get(hash);
} catch (error) {
  if (isStoreError(error)) {
    console.log(error.kind); // unsupported
  }
}
```

## Share a blob

`share(hash, { expiresInS })` gives another party a link to read one blob until it expires. `expiresInS` is a positive integer, and the result is a `SharedLink`: `url`, `expiresAt`, `expiresInS` and, when the link is shorter than asked, `limitedBy`. The store refuses an `expiresInS` that is not a positive integer, or that exceeds the adapter's longest link (`maxExpiresInS` in `describe().operations.share`), with `invalid_input`.

An `s3` store signs a `GetObject` URL (SigV4), after it finds the blob (`not_found` when absent). A plain GET with no headers reads it, from a browser or any HTTP client. The longest link is 604800 s (7 days). A credential that lapses sooner shortens the link to the credential's remaining whole seconds, and the link says so: `limitedBy` is `"credential"`, and `expiresInS` and `expiresAt` hold the shorter life. A credential with under 1 s left fails `expired`. Until a call or a credential answer says more, the `s3` store reports `share` as `unknown`. It signs the options as `response-content-type` and `response-content-disposition` query parameters.

An `az` store, after it finds the blob (`not_found` when absent), returns a read-only (`sp=r`) SAS URL. The longest link is 604800 s (7 days). What signs it depends on the credential:

- `accountKey` signs a service SAS locally, with no request. A credential answer whose `expiresAt` comes sooner shortens the link to it with `limitedBy: "credential"`; under 1 s left fails `expired`. `describe()` reports `share` as `allowed`.
- `identity` requests a user delegation key valid until the link expires and signs a user delegation SAS. The link is not shortened, because it lasts until it expires even if the token lapses. A refused key request fails `forbidden`. `describe()` reports `share` as `unknown` until a call shows.
- `sas` cannot sign another link. `share` fails `forbidden` with `details.accepts: ["accountKey", "identity"]`, and `describe()` reports `share` as `denied`.

The permissions each credential needs are in [Azure list, remove and share](adapters.md#azure-list-remove-and-share).

A `gs` store signs a V4 URL in path style (`https://storage.googleapis.com/<bucket>/<object>?X-Goog-…`), after it finds the blob (`not_found` when absent). Only `host` is signed, so a plain GET reads it. With a `serviceAccount` credential it signs locally with the private key, needs no extra IAM permission, and the reader gets what the service account can read (`storage.objects.get`). The longest link is 604800 s, and a credential `expiresAt` that comes sooner shortens it as on `s3`. With an `identity` credential it signs through the IAM Credentials API `signBlob` as the identity's service account, which needs `iam.serviceAccounts.signBlob` on that account (`roles/iam.serviceAccountTokenCreator`) and `iamcredentials.googleapis.com` enabled; a refused `signBlob` fails `forbidden`. The longest link is then 43200 s (12 hours) and is never shortened, so `limitedBy` is absent. A credential that cannot sign, such as user credentials from `gcloud auth application-default login` or workload identity federation without service account impersonation, makes `share` fail `unsupported`. See [Azure Blob and Google Cloud Storage](adapters.md#azure-blob-and-google-cloud-storage).

A shared link can also set what the browser is told about the file: `contentType` (a media type such as `image/png`), `fileName` and `disposition` (`"inline"` or `"attachment"`). The link then answers with that `Content-Type` and a `Content-Disposition` carrying the file name, and a reader cannot change them, because they are part of the signature. A `fileName` alone means `attachment`; a `disposition` alone sends a bare `inline` or `attachment`. With none of the three, the link serves the object's stored type. The store refuses any other option, and a malformed `contentType`, `fileName` (empty, not a string, or holding a lone surrogate) or `disposition`, with `invalid_input` and `details.option` naming it, before any request. A store that cannot set them fails `unsupported`. `az` signs them as SAS `rscd` and `rsct`, and `gs` as V4 `response-content-disposition` and `response-content-type`.

**Untrusted uploads.** A browser that shows a file inline renders it from the bucket's origin. HTML or SVG can run script there, and a declared type that the bytes do not match can be sniffed into one that does. So serve an upload you do not control with `disposition: "attachment"` (the default whenever you give a `fileName`). Use `inline` only for content you trust or have checked, with a fixed safe type such as `image/png` rather than a type taken from the uploader, and never with `text/html` or `image/svg+xml` for user content.

## Upload links

`uploadLink(hash, { size, expiresInS })` lets another party, such as a browser, upload one blob straight to the bucket, so the bytes do not pass through your server. `size` is a non-negative safe integer and `expiresInS` a positive one; the result is an `UploadLink`: `url`, `method` (always `"PUT"`), `headers`, `expiresAt`, `expiresInS` and, when the link is shorter than asked, `limitedBy`. A bad hash, a bad `size`, or an `expiresInS` that is not a positive integer or exceeds `maxExpiresInS` in `describe().operations.upload` fails `invalid_input`. The link is signed locally and no request is sent, so it does not check that the blob is held. Until a call or a credential answer says more, `upload` is `unknown`; a refusal from the service reports it as `denied`.

Only an `s3` store with the default `conditionalWrites` offers `uploadLink`. The link is a SigV4 presigned `PutObject` URL. The uploader sends exactly `link.headers` (`if-none-match: *` and `x-amz-checksum-sha256`, the base64 of the hash, plus `cache-control` on a store with `cacheControl=immutable`) with the body, and the body's own `Content-Length` must equal `size`; a browser sets that itself. The longest link is 604800 s (7 days). A credential that lapses sooner shortens it with `limitedBy: "credential"`, and one with under 1 s left fails `expired`. With `conditionalWrites=false` the service cannot refuse an overwrite, so the store has no `uploadLink` and `describe()` reports `upload` as `unsupported`. The bucket's CORS rules must allow `PUT` from the page's origin with the headers `if-none-match` and `x-amz-checksum-sha256` (and `cache-control` with `cacheControl=immutable`, and `content-type` if the page sends one).

The link signs three conditions. What each service does with them differs:

| Service             | Another size                         | Overwrite of a held key           | Other bytes              | Evidence                                                                                      |
| ------------------- | ------------------------------------ | --------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------- |
| AWS S3              | refused: 403 `SignatureDoesNotMatch` | refused: 412 `PreconditionFailed` | refused: 400 `BadDigest` | AWS documents conditional writes and checksums                                                |
| Cloudflare R2       | expected refused                     | expected refused                  | expected refused         | Cloudflare's documentation; not run by this package's tests                                   |
| Versity Gateway     | refused                              | refused                           | refused                  | this package's tests upload through the link                                                  |
| SeaweedFS           | refused                              | refused                           | unknown                  | this package's tests check size and overwrite, not other bytes                                |
| Other S3-compatible | unknown                              | unknown                           | unknown                  | a service that ignores `If-None-Match` or the checksum could take an overwrite or other bytes |

`az` and `gs` stores offer no `uploadLink`, and `describe()` reports `upload` as `unsupported`. A SAS signs no request header, so on `az` it cannot bind the body's size or SHA-256, and Azure checks only an MD5 or CRC64 that the client chooses to send. On `gs` a V4 signed URL could bind the size and refuse an overwrite, but Cloud Storage checks only MD5 and CRC32C, never SHA-256, so other bytes could sit under the key and no later upload through a link could replace them. To take uploads on those stores, receive the bytes in your app and call `putStream`, or use an `s3` store.

Confirm the bytes before you use them. When your app learns the browser finished, read the blob with a verified read: `store.get(hash)`, or for a large blob drain `store.getStream(hash)`, which errors `hash_mismatch` at its end. On `hash_mismatch`, call `store.remove(hash)` so the key is free again. Until the read passes, treat the upload as unverified, for example by keeping your record of it pending. On a service that enforces SHA-256 the read still guards against a misconfiguration. `stat(hash)` confirms the blob is present and its size cheaply, but not its bytes. A runnable program: [Let a browser upload a blob](recipes.md#let-a-browser-upload-a-blob).

## Combine stores

Three builders make one store out of stores your app has already opened. Each returns a `StoreAdapter`; pass it to `openBlobStore` in `adapters` and open its scheme. The options are in the [reference](reference.md#combined-stores).

- A fallback store (`createFallbackAdapter`) reads from the first store and moves on to the next when a store lacks the blob, cannot be reached or holds a damaged copy. A write goes to every store, or to the first and then the others.
- A cache store (`createCacheAdapter`) keeps recent blobs from an origin in a cache store, typically a `file:` folder, within a size limit. The origin holds every blob.
- A tiered store (`createTieredAdapter`) sends each written blob to one of two stores, by size or by a rule, and reads from either.

Every read is still checked against its hash. A damaged copy in a fallback or cache store is skipped and the next store answers; it is never served. `describe()` joins the stores' identities with `+` and reports each operation as what the stores together can do, and `share` and `upload` as `unsupported`.

```ts
import { pathToFileURL } from "node:url";
import { createFallbackAdapter, openBlobStore } from "@clockgrove/grovestore";

const main = await openBlobStore(pathToFileURL("main").href);
const copy = await openBlobStore(pathToFileURL("copy").href);
const hash = await copy.put("only in the copy");

const adapter = createFallbackAdapter({ stores: [main, copy] });
const combined = await openBlobStore("fallback:", { adapters: [adapter] });
console.log(await main.has(hash)); // false
console.log(new TextDecoder().decode(await combined.get(hash))); // only in the copy
console.log((await combined.describe()).operations.share.state); // unsupported
```

### Listing

A combined store lists its entries from the main store, not from a copy, unless the app sets `olderList: true`. A copy can lag behind the main store, so its list may miss new blobs or still show blobs that were removed. A sweep built on such a list would remove blobs still in use, and a pass that looks for what changed would skip new ones. So when the main store cannot list, a fallback store throws its error. With `olderList: true` the app accepts the next store's list, which may be older.

A cache folder holds only some blobs, so a cache store always lists from its origin. A tiered store keeps each blob in one of its stores, so it lists both stores, merged, with each hash once.

## Serve a store over HTTP

`serveStore` turns a store, or the files of `openFiles`, into a `Request` to `Response` handler that Next.js, Hono, Express and Cloudflare Workers can call. The handler is open to nobody until you say so:

- **Refused by default.** Every operation passes the `authorize` function you write first, and a refusal is 403. It can limit names to a prefix, set a size limit and list the media types an upload may have.
- **Origins.** A change from another origin is refused unless you list the origin.
- **Attachments.** A download is an attachment with `nosniff` and a sandboxing policy, so a stored web page cannot run on your origin.
- **Nothing sensitive in errors.** An error answer carries the error kind and a short reason. A credential, a bucket name and a local path stay in your `onError` log.
- **The bucket gets large files.** Where the store supports it, a browser sends a large file straight to the bucket, and the server adds the entry only after it has checked the stored size and hash.

A browser upload can skip the bytes. With `reuseStored: true`, the client of `@clockgrove/grovestore/browser` hashes the file, names the hash in `POST <name>?stored` and, when the store already holds those bytes at that size, the server records the name and no bytes travel. The option is off by default because naming a hash is enough to link those bytes: a caller who learns a hash can give it a name of their own, so turn it on only where `authorize` already lets that caller write, and see [Upload and show files from a browser](recipes.md#upload-and-show-files-from-a-browser).

A download answers `Range`, `ETag` (the hash) and `If-None-Match`. The recipes run it on each host: [Serve files over HTTP](recipes.md#serve-files-over-http). Every option and status: [serveStore](reference.md#servestore).

## Rules

`withRules(store, rules)` returns a store that keeps to the rules an app sets once, so every call follows them: `maxSize`, allowed `types`, `names`, `checks` that read the content, a longest life for links (`maxLinkLifeS`), and `forceDownload` for share links. A call that breaks a rule throws a `RuleError`, a `StoreError` of kind `invalid_input` whose `rule` is `"size"`, `"type"`, `"name"`, `"check"` or `"link"`, and nothing is stored or signed.

The rules that read content run after the bytes are hashed and before any are sent, so a stream waits in `put`'s temporary file and memory stays flat. The type judged against `types` is what the first bytes show (`detectType` knows the common image, audio, video, archive, font and document formats), and a claimed type counts only when the bytes agree with it or show no known format. With `types` set, content whose type is unknown and unclaimed is refused. A check returns `false` to refuse, or throws to fail the call with its own error.

Rules bound what one store takes and shares; they hold only for calls through the wrapped store, and a link made before the rules, or by another store over the same place, is not covered. For a direct upload the bytes never pass through the app, so `serveStore` checks the claim before it signs the link and confirms the bytes after they arrive: it reads the blob verified and applies the rules and checks before the file entry is written. See [Rules](reference.md#rules) and [Limit what a store takes](recipes.md#limit-what-a-store-takes).

## describe(): what this store lets you do

`describe()` reports who the store acts as and the state of each operation, so an app can hide an upload button the caller cannot use.

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
const description = await store.describe();
console.log(description.scheme); // file
console.log(description.auth); // local
console.log(description.operations.put.state); // allowed
console.log(description.operations.put.learnedBy); // probe
console.log(description.operations.share.state); // unsupported
```

Each operation has a `state`:

| `state`       | Meaning                                                    |
| ------------- | ---------------------------------------------------------- |
| `allowed`     | the store lets this caller do it                           |
| `denied`      | the store has it and refuses this caller                   |
| `unsupported` | the store has no such operation                            |
| `unknown`     | the store has it, and nothing has said yet whether you may |

and a `learnedBy` that says how the state is known:

| `learnedBy`  | Source                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------ |
| `adapter`    | the adapter states it from what the store is                                               |
| `probe`      | the adapter checked (a folder's permissions), or a call showed it (success or `forbidden`) |
| `credential` | the credential answer listed which operations it permits                                   |

The store keeps what it learns. A call that succeeds marks its operation `allowed`; one that fails `forbidden` marks it `denied`. The latest thing learned wins over the adapter's own report. `put`, `putStream` and `putFile` count as `put`; `get`, `getStream`, `getFile` and `getRangeUnverified` count as `get`; `stat` counts as `has`.

The description also carries `uri`, `scheme`, `identity`, `auth` (`none`, `local`, `bearer`, `basic`, `key`, `accountKey`, `serviceAccount`, `sas`, `profile` or `identity`) and, when the adapter knows, `versioning` (`on`, `off` or `unknown`: whether the store keeps old versions of an object).

Azure and GCS report the `identity` supplied by the credential source. If omitted, Azure reports the account name for `accountKey` or the string `sas` for a SAS token. For `serviceAccount`, GCS defaults to the service account email. Other adapters can report the OS user, an access key id, a caller ARN or `anonymous`.

## Errors

Every failure is a `StoreError` (an abort is not: see [Cancellation and timeouts](#cancellation-and-timeouts)) with a `kind`, a `message`, a `details` object and, when there is one, a `cause`. Branch on `kind`, never on `message`.

| Kind                | When                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `invalid_input`     | a URI the adapter refuses, a hash that is not 64 lowercase hex, or bytes, a stream, a size or a local path that cannot be used |
| `unknown_scheme`    | no adapter serves the URI's scheme                                                                                             |
| `not_found`         | the store has no blob with that hash                                                                                           |
| `hash_mismatch`     | the bytes read or written do not match the hash (or, for a write, the size)                                                    |
| `unauthenticated`   | the store needs a credential that no source gave, or rejected the one it got                                                   |
| `forbidden`         | the store refuses this caller the operation                                                                                    |
| `unsupported`       | the store does not offer the operation, or a needed package is not installed                                                   |
| `unavailable`       | the store could not be used or reached; any non-`StoreError` an adapter throws becomes this, with the original as `cause`      |
| `credential_failed` | a credential source threw, or answered with a kind the adapter cannot use                                                      |
| `expired`           | a credential or session token has lapsed                                                                                       |

```ts
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);
try {
  await store.get("0".repeat(64));
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // not_found
  console.log(error.details.hash); // 0000000000000000000000000000000000000000000000000000000000000000
}
```

`STORE_ERROR_KINDS` lists every kind, for exhaustive handling.

## Cancellation and timeouts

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

## Credential sources

A store asks your credential sources how to authenticate. A source can supply credentials directly or select a vendor SDK to resolve them. Only a `profile` or `identity` answer opts in to SDK credential discovery.

A source is a `name` and a `resolve(request)` function:

- `request` carries the store's `scheme` and `uri` (without credentials), `accepts` (the credential kinds the adapter can use, in its order of preference) and `operations` (what the adapter means to do with it).
- `resolve` returns one answer, or `undefined` to pass to the next source:
  - `{ kind: "bearer", token, identity?, expiresAt?, operations? }` (also the read-write token for Vercel Blob)
  - `{ kind: "basic", username, password, identity?, operations? }`
  - `{ kind: "accountKey", accountKey, expiresAt?, identity?, operations? }` for Azure
  - `{ kind: "serviceAccount", projectId, clientEmail, privateKey, expiresAt?, identity?, operations? }` for GCS
  - `{ kind: "sas", token, expiresAt?, identity?, operations? }` for Azure
  - `{ kind: "profile", profile, identity?, operations? }` for S3
  - `{ kind: "identity", identity?, operations? }` for S3, Azure, GCS or Vercel Blob
  - `{ kind: "key", id, secret, sessionToken?, expiresAt?, identity?, operations? }`

Sources are asked in the order you list them, and the first answer wins.

- An answer whose `kind` is not in `accepts` fails `credential_failed`.
- A `StoreError` a source throws reaches the caller unchanged; throw one of kind `unauthenticated`, `forbidden` or `credential_failed` to stop the search.
- Anything else a source throws becomes `credential_failed`, naming the source, with the thrown value as `cause`.
- `operations` in an answer tells `describe()` which operations the credential permits (see [Scoped keys](recipes.md#show-what-a-scoped-key-permits)).
- `expiresAt` gives the credential expiry. Reopen an `az` or `gs` store with a fresh credential when its `accountKey`, `serviceAccount` or `sas` answer expires. The `s3` adapter asks its sources for a fresh key once the held one lapses.

What no answer means is up to the adapter. `az`, `gs`, `s3` and `vercel-blob` fail `unauthenticated` when they open; `https` never asks and never sends a credential; `file` and `memory` never ask.

### Profiles and platform identities

Install the [storage SDK](adapters.md) for your store and the additional optional peer below. GroveStore loads the extra package only for these answers. A missing package fails `unsupported` with its name, version range and install command.

| Scheme        | What to return from `resolve`                 | SDK credential source                                              | Additional install                                       |
| ------------- | --------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------- |
| `s3`          | `{ kind: "profile", profile: "development" }` | Named AWS profile, such as a signed-in IAM Identity Center profile | `npm install @aws-sdk/credential-provider-ini@^3.974.2`  |
| `s3`          | `{ kind: "identity" }`                        | AWS default credential provider chain                              | `npm install @aws-sdk/credential-provider-node@^3.973.2` |
| `az`          | `{ kind: "identity" }`                        | Azure `DefaultAzureCredential`                                     | `npm install @azure/identity@^4.14.1`                    |
| `gs`          | `{ kind: "identity" }`                        | Google Application Default Credentials                             | `npm install google-auth-library@^11.4.1`                |
| `vercel-blob` | `{ kind: "identity" }`                        | Vercel OIDC token (`VERCEL_OIDC_TOKEN`)                            | none; `@vercel/blob` reads it                            |

Return these answers only for stores you trust to use the selected identity. The SDK can consult local settings, environment variables or the platform's identity service. For a named profile, replace `development` with the name you signed in to.

`describe()` reports the answer's `kind` as `auth`, a public identity label and the SDK's expiry as an `expiresAt` Date when available. The description omits the token. Supply a non-secret `identity` label if you need a stable display name. Otherwise the label can be a caller ARN, profile name, access key ID, service account email or the provider's name. Azure uses `DefaultAzureCredential` when no label is supplied.

If the service reports expiry during `put(bytes)`, the adapter can renew the credential through the SDK and retry the same bytes once. If renewal fails or the new credential also expires, `expired` explains how to restore the credential. For example, sign in again to the named AWS profile or restore the platform identity. An already consumed `putStream` body cannot be replayed. To retry that upload, open a new stream.
