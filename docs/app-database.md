# Recipes for your app's database

GroveStore stores bytes by hash. Names, owners, counts and search indexes belong in your app's own database. These recipes keep them in SQLite through Node's built-in `node:sqlite` (`DatabaseSync`) or in plain objects, so they add no dependency. Each one is a complete program in TypeScript: save it as `recipe.mts` and run `node recipe.mts`. They use in-memory stores and databases so they run anywhere; open a `file` or `s3` store and a database file in their place.

- [Keep a name that points to the latest blob](#keep-a-name-that-points-to-the-latest-blob)
- [Count references and delete at zero](#count-references-and-delete-at-zero)
- [Erase one person's files](#erase-one-persons-files)
- [Keep search chunks beside their source](#keep-search-chunks-beside-their-source)
- [Import a file from a Drive-style service](#import-a-file-from-a-drive-style-service)

## Keep a name that points to the latest blob

Give a name a current blob, such as one memory text an agent keeps adding to, without two writers overwriting each other. An update stores the new blob first, then moves the name with a compare-and-swap on its `version`. When the swap changes no row, another writer got there first: read the current blob again and retry, up to a fixed number of attempts. The blob a name moved away from stays in the store until the [count](#count-references-and-delete-at-zero) or [sweep](recipes.md#sweep-blobs-no-record-uses) recipe removes it.

```ts
import { DatabaseSync } from "node:sqlite";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE names (name TEXT PRIMARY KEY, hash TEXT NOT NULL, version INTEGER NOT NULL)");

type Row = { hash: string; version: number };

async function update(name: string, change: (text: string) => string, attempts = 5) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const row = db.prepare("SELECT hash, version FROM names WHERE name = ?").get(name) as
      | Row
      | undefined;
    const text = row ? new TextDecoder().decode(await store.get(row.hash)) : "";
    const hash = await store.put(change(text));
    const result = row
      ? db
          .prepare(
            "UPDATE names SET hash = ?, version = version + 1 WHERE name = ? AND version = ?",
          )
          .run(hash, name, row.version)
      : db
          .prepare(
            "INSERT INTO names (name, hash, version) VALUES (?, ?, 1) ON CONFLICT DO NOTHING",
          )
          .run(name, hash);
    if (Number(result.changes) === 1) return;
  }
  throw new Error(`${name} kept changing; gave up after ${attempts} attempts`);
}

const addLine = (line: string) => (text: string) => (text ? `${text}\n${line}` : line);
await Promise.all([
  update("memory", addLine("ana likes tea")),
  update("memory", addLine("ben likes rice")),
]);

const { hash, version } = db
  .prepare("SELECT hash, version FROM names WHERE name = 'memory'")
  .get() as Row;
const lines = new TextDecoder().decode(await store.get(hash)).split("\n");
console.log(lines.sort()); // [ 'ana likes tea', 'ben likes rice' ]
console.log(version); // 2
```

Both writers read the same row and store their blob, but only one swap succeeds; the other re-reads the merged text and adds its line again. Without the `version` check the second write would silently drop the first line.

## Count references and delete at zero

Keep one row per hash that says how many records use it, and delete the blob when the count has stayed at zero for a grace period. Attaching stores the blob with `refresh: true` before it raises the count, so a blob that is waiting to be collected gets a current write time. The collect pass removes with `notWrittenAfter`, so an upload that lands after the cutoff survives, and it drops the row only when the blob was removed and the count is still zero.

```ts
import { DatabaseSync } from "node:sqlite";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const removeIf = store.removeIf?.bind(store);
if (!removeIf) throw new Error(`${store.uri} cannot remove conditionally`);
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE refs (hash TEXT PRIMARY KEY, count INTEGER, zero_since INTEGER NULL)");

async function attach(bytes: string): Promise<string> {
  const hash = await store.put(bytes, { refresh: true });
  db.prepare(
    "INSERT INTO refs (hash, count) VALUES (?, 1) ON CONFLICT (hash) DO UPDATE SET count = count + 1, zero_since = NULL",
  ).run(hash);
  return hash;
}

function detach(hash: string) {
  db.prepare(
    "UPDATE refs SET zero_since = CASE WHEN count = 1 THEN ? ELSE zero_since END, count = count - 1 WHERE hash = ?",
  ).run(Date.now(), hash);
}

async function collect(cutoff: number): Promise<string[]> {
  const rows = db
    .prepare("SELECT hash FROM refs WHERE count = 0 AND zero_since <= ?")
    .all(cutoff) as { hash: string }[];
  const removed: string[] = [];
  for (const { hash } of rows) {
    const result = await removeIf(hash, { notWrittenAfter: cutoff });
    if (result.status !== "removed") continue;
    if (db.prepare("DELETE FROM refs WHERE hash = ? AND count = 0").run(hash).changes)
      removed.push(hash);
  }
  return removed;
}

const report = await attach("quarterly report");
const draft = await attach("draft");
detach(report);
detach(draft);

const graceMs = 0; // in production, longer than the slowest upload: a day, say
await new Promise((resolve) => setTimeout(resolve, 50));
const cutoff = Date.now() - graceMs;
await new Promise((resolve) => setTimeout(resolve, 50));
await store.put("quarterly report", { refresh: true }); // an upload of the same bytes, before its record is saved

console.log((await collect(cutoff)).includes(draft)); // true
console.log(await store.removeIf?.(report, { notWrittenAfter: cutoff })); // { status: 'kept', reason: 'newer' }
await attach("quarterly report");
console.log(db.prepare("SELECT count FROM refs WHERE hash = ?").get(report)?.count); // 1
console.log(await store.has(report), await store.has(draft)); // true false
```

The upload arrived after the cutoff, so the blob was kept and its row stayed at zero until the attach made it one. Pick a grace longer than the slowest upload, so a blob is never collected between its upload and its attach.

## Erase one person's files

Delete every file row of one owner, then remove the blobs no other row uses. Each removal passes `notWrittenAfter` a cutoff a grace period before the check, and saving stores the blob with `refresh: true` before it inserts the row, so a blob someone saves again during the erase stays: its write time is after the cutoff as long as the grace is longer than the time between a save's `put` and its insert. Pick a grace longer than the slowest save; with a shorter one, a save that stores its blob before the cutoff and inserts its row after the check loses the blob. A blob kept for being newer is returned in `later`; call `finish` on those once the grace has passed. A hash another owner also holds is kept and reported, because deleting it would erase their file.

```ts
import { DatabaseSync } from "node:sqlite";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const removeIf = store.removeIf?.bind(store);
if (!removeIf) throw new Error(`${store.uri} cannot remove conditionally`);
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE files (id INTEGER PRIMARY KEY, owner TEXT, name TEXT, hash TEXT)");
const graceMs = 50; // in production, longer than the slowest save: a day, say
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function save(owner: string, name: string, text: string): Promise<string> {
  const hash = await store.put(text, { refresh: true });
  db.prepare("INSERT INTO files (owner, name, hash) VALUES (?, ?, ?)").run(owner, name, hash);
  return hash;
}

async function finish(hashes: string[]) {
  const cutoff = Date.now() - graceMs;
  const removed: string[] = [];
  const shared: string[] = [];
  const later: string[] = [];
  for (const hash of hashes) {
    if (db.prepare("SELECT 1 FROM files WHERE hash = ?").get(hash)) {
      shared.push(hash);
      continue;
    }
    const result = await removeIf(hash, { notWrittenAfter: cutoff });
    if (result.status === "removed") removed.push(hash);
    else if (result.reason === "newer") later.push(hash);
  }
  return { removed, shared, later };
}

async function erase(owner: string) {
  db.exec("BEGIN");
  const hashes = (
    db.prepare("SELECT DISTINCT hash FROM files WHERE owner = ?").all(owner) as { hash: string }[]
  ).map((row) => row.hash);
  db.prepare("DELETE FROM files WHERE owner = ?").run(owner);
  db.exec("COMMIT");
  return finish(hashes);
}

const scan = await save("ana", "scan.pdf", "ana's scan");
const menu = await save("ana", "menu.txt", "the weekly menu");
await wait(graceMs * 2);

const [, first] = await Promise.all([save("ben", "menu.txt", "the weekly menu"), erase("ana")]);
console.log(first.removed.length, first.shared.length + first.later.length); // 1 1
await wait(graceMs * 2);
const second = await finish(first.later);
console.log(second.removed.length); // 0
console.log(await store.has(scan), await store.has(menu)); // false true
```

Ben saves the menu while Ana's files are erased. Whether his row lands before the check (`shared`) or after it (`later`, then `shared` once `finish` runs), his blob stays, because his save refreshed its write time past the cutoff. A kept hash still belongs to its other owners; erase those rows as well to erase it for everyone. For versions, soft delete, upload and share links and what each store promises, see [erasure](erasure.md).

## Keep search chunks beside their source

Split each text into paragraphs, store them in a table and search them with `LIKE`. The chunks belong to a hash, so identical texts are chunked once, and a replace or remove deletes a hash's chunks when no doc uses it any more. Each step that checks a table runs without an `await` inside it, so no other call can change the rows between the check and the write. That guards the rows, not the blob: an `index` of the same text may have stored its blob and not yet inserted its doc. So the release removes the blob with `notWrittenAfter` a grace period before its check, and `index` stores with `refresh: true`; a blob stored within the grace stays. Pick a grace longer than the slowest `index`; with a shorter one, an `index` that stores its blob before the cutoff and inserts its doc after the check loses the blob. A blob kept that way whose doc never arrives stays until the [sweep](recipes.md#sweep-blobs-no-record-uses) recipe removes it.

```ts
import { DatabaseSync } from "node:sqlite";
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const removeIf = store.removeIf?.bind(store);
if (!removeIf) throw new Error(`${store.uri} cannot remove conditionally`);
const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE docs (id TEXT PRIMARY KEY, hash TEXT);
  CREATE TABLE chunks (hash TEXT, position INTEGER, text TEXT, PRIMARY KEY (hash, position));
`);
const graceMs = 50; // in production, longer than the slowest index: a day, say
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function release(hash: string) {
  const cutoff = Date.now() - graceMs;
  if (db.prepare("SELECT 1 FROM docs WHERE hash = ?").get(hash)) return;
  db.prepare("DELETE FROM chunks WHERE hash = ?").run(hash);
  await removeIf(hash, { notWrittenAfter: cutoff });
}

async function index(id: string, text: string) {
  const hash = await store.put(text, { refresh: true });
  const old = db.prepare("SELECT hash FROM docs WHERE id = ?").get(id) as
    | { hash: string }
    | undefined;
  db.prepare(
    "INSERT INTO docs (id, hash) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET hash = excluded.hash",
  ).run(id, hash);
  if (!db.prepare("SELECT 1 FROM chunks WHERE hash = ?").get(hash)) {
    const insert = db.prepare("INSERT INTO chunks (hash, position, text) VALUES (?, ?, ?)");
    text.split(/\n\n+/).forEach((paragraph, position) => insert.run(hash, position, paragraph));
  }
  if (old && old.hash !== hash) await release(old.hash);
}

async function remove(id: string) {
  const old = db.prepare("SELECT hash FROM docs WHERE id = ?").get(id) as { hash: string };
  db.prepare("DELETE FROM docs WHERE id = ?").run(id);
  await release(old.hash);
}

const search = (word: string) =>
  (
    db
      .prepare(
        "SELECT DISTINCT docs.id FROM chunks JOIN docs ON docs.hash = chunks.hash WHERE chunks.text LIKE ? ORDER BY docs.id",
      )
      .all(`%${word}%`) as { id: string }[]
  ).map((row) => row.id);
const chunkCount = () => (db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n;

const tides = "Tides rise twice a day.\n\nThe moon pulls the water.";
await index("a", tides);
await index("b", tides);
await index("c", "Bread needs flour.");
console.log(search("moon"), chunkCount()); // [ 'a', 'b' ] 3

await index("a", "Moss grows on the north side.");
console.log(search("moon"), chunkCount()); // [ 'b' ] 4

const { hash: tidesHash } = db.prepare("SELECT hash FROM docs WHERE id = 'b'").get() as {
  hash: string;
};
await wait(graceMs * 2);
await Promise.all([remove("b"), index("d", tides)]);
console.log(search("moon"), chunkCount()); // [ 'd' ] 4
console.log(await store.has(tidesHash)); // true

await wait(graceMs * 2);
await remove("d");
console.log(search("moon"), chunkCount()); // [] 2
console.log(await store.has(tidesHash)); // false
```

The second line shows the old text's chunks kept for `b` after `a` moved on. The third shows `d` indexing the same text while `b` goes: its chunks and blob stay. The last shows them gone with their blob once `d` goes too.

## Import a file from a Drive-style service

Copy a file from a Drive-style service into a store, once per revision. The service is an import source, not a store: the program asks it for a revision and downloads the bytes only when the app has not stored that revision yet. The object below stands in for a client; a real one (Google Drive, OneDrive, Dropbox) goes in its place and needs only the same two calls. `put` takes the download stream of unknown size and streams it into the store.

```ts
import { DatabaseSync } from "node:sqlite";
import { openBlobStore } from "@clockgrove/grovestore";

type Metadata = { id: string; name: string; mimeType: string; revision: string };

const remote = { name: "budget.txt", revision: "r1", text: "budget, first draft" };
const drive = {
  async metadata(id: string): Promise<Metadata> {
    return { id, name: remote.name, mimeType: "text/plain", revision: remote.revision };
  },
  async download(_id: string): Promise<ReadableStream<Uint8Array>> {
    return new Blob([remote.text]).stream();
  },
};

const store = await openBlobStore("memory:");
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE imports (source_id TEXT PRIMARY KEY, revision TEXT, hash TEXT, name TEXT)");

async function importFile(id: string): Promise<"stored" | "skipped"> {
  const { name, revision } = await drive.metadata(id);
  const seen = db.prepare("SELECT revision FROM imports WHERE source_id = ?").get(id) as
    | { revision: string }
    | undefined;
  if (seen?.revision === revision) return "skipped";
  const hash = await store.put(await drive.download(id));
  db.prepare(
    "INSERT INTO imports (source_id, revision, hash, name) VALUES (?, ?, ?, ?) ON CONFLICT (source_id) DO UPDATE SET revision = excluded.revision, hash = excluded.hash, name = excluded.name",
  ).run(id, revision, hash, name);
  return "stored";
}

console.log(await importFile("file-1")); // stored
console.log(await importFile("file-1")); // skipped
remote.revision = "r2";
remote.text = "budget, final";
console.log(await importFile("file-1")); // stored

const row = db.prepare("SELECT hash FROM imports WHERE source_id = 'file-1'").get() as {
  hash: string;
};
console.log(new TextDecoder().decode(await store.get(row.hash))); // budget, final
```

The earlier revision's blob stays in the store; the [count](#count-references-and-delete-at-zero) or [sweep](recipes.md#sweep-blobs-no-record-uses) recipe removes it once no row names it.
