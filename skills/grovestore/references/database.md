# Records in your own database

`openFiles` keeps names and metadata in the store. Owners, reference counts and search indexes, and names that must be unique or change in a transaction, belong in your app's database. The recipes keep them in SQLite through `node:sqlite` with no extra dependency.

## Let several writers update one name

When more than one process or agent can change what a name points to, no update may be lost:

1. Read the name's row, then its blob.
2. Store the new content with `put` before you touch the row, so a reader never finds a name whose blob is missing.
3. Move the name only if the row is still the one you read, in one statement. Check that it changed a row.
4. When it changed none, another writer got there first: read the new text, apply the change again and retry. Stop after a fixed number of attempts and throw, so a busy name or a bug fails where someone sees it and does not loop for good.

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

`change` can run more than once, so it must build only on its argument and have no side effects. The blob a name moved away from stays in the store: see [Delete safely](delete.md) before you remove it.

## More recipes

- [Count references and delete at zero](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#count-references-and-delete-at-zero)
- [Erase one person's files](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#erase-one-persons-files)
- [Import a file from a drive-style service](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#import-a-file-from-a-drive-style-service)
- [Keep search chunks beside their source](https://github.com/clockgrove/grovestore/blob/main/docs/app-database.md#keep-search-chunks-beside-their-source)
