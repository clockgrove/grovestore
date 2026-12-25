# Find what changed since the last pass

Report the blobs added, removed and rewritten since the previous listing, with no blob read. The previous pass is a snapshot file with one line per blob: its hash and write identity. `listEntries()` and the snapshot are both in ascending hash order, so one merge walk compares them and writes the new snapshot as it goes. A checkpoint file holds the last hash, the counts and the snapshot's length so far. An interrupted pass calls `listEntries({ after })` and carries on from there instead of starting over. A rewritten blob has the same hash and a different write identity.

```ts
import { createReadStream } from "node:fs";
import { access, mkdtemp, open, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";
import type { BlobStore } from "@clockgrove/grovestore";

interface Progress {
  after?: string;
  bytes: number;
  added: number;
  removed: number;
  rewritten: number;
}

async function pass(store: BlobStore, dir: string): Promise<string> {
  if (!store.listEntries) throw new Error(`${store.uri} cannot list entries`);
  const [previous, next, checkpoint] = ["previous", "next", "checkpoint"].map((n) => join(dir, n));
  const progress: Progress = await readFile(checkpoint, "utf8").then(JSON.parse, () => ({
    bytes: 0,
    added: 0,
    removed: 0,
    rewritten: 0,
  }));
  const { after } = progress;
  await truncate(next, progress.bytes).catch(() => writeFile(next, ""));

  const lines = await access(previous).then(
    () => createInterface({ input: createReadStream(previous) })[Symbol.asyncIterator](),
    () => (async function* (): AsyncGenerator<string> {})(),
  );
  let old = await lines.next();
  const advance = async () => {
    do old = await lines.next();
    while (!old.done && after !== undefined && old.value.slice(0, 64) <= after);
  };
  while (!old.done && after !== undefined && old.value.slice(0, 64) <= after)
    old = await lines.next();

  const out = await open(next, "a");
  let count = 0;
  for await (const { hash, identity } of store.listEntries(after ? { after } : {})) {
    const line = `${hash} ${JSON.stringify(identity)}`;
    while (!old.done && old.value.slice(0, 64) < hash) {
      progress.removed++;
      await advance();
    }
    if (!old.done && old.value.slice(0, 64) === hash) {
      if (old.value !== line) progress.rewritten++;
      await advance();
    } else {
      progress.added++;
    }
    await out.appendFile(`${line}\n`);
    progress.bytes += Buffer.byteLength(line) + 1;
    progress.after = hash;
    if (++count % 1000 === 0) await writeFile(checkpoint, JSON.stringify(progress));
  }
  while (!old.done) {
    progress.removed++;
    await advance();
  }
  await out.close();
  // Drop the checkpoint first: a crash before the rename then restarts the pass instead of resuming a stale one.
  await rm(checkpoint, { force: true });
  await rename(next, previous);
  return `added ${progress.added} removed ${progress.removed} rewritten ${progress.rewritten}`;
}

const dir = await mkdtemp(join(tmpdir(), "changes-"));
const store = await openBlobStore(pathToFileURL(join(dir, "blobs")).href);
const [one] = await Promise.all(["one", "two", "three"].map((text) => store.put(text)));
console.log(await pass(store, dir)); // added 3 removed 0 rewritten 0

await store.put("four");
await store.remove?.(one);
console.log(await pass(store, dir)); // added 1 removed 1 rewritten 0
console.log(await pass(store, dir)); // added 0 removed 0 rewritten 0
```

A new hash can sort anywhere, so `after` resumes an interrupted pass; it does not find new blobs on its own. Each pass reads the whole listing and no blob. S3 and GCS return up to 1,000 names per request and Azure up to 5,000, so a pass over 1,000,000 blobs is about 1,000 list requests on S3 or GCS and 200 on Azure. A `file` pass is one directory read plus one stat per blob for `listEntries`: 6.2 s for 200,000 blobs. On the cloud stores memory stays at one entry at a time, because the snapshot is streamed; a `file` store holds the names after `after` while it sorts them, about 230 bytes each ([measured](../adapters/file.md)). Check `(await store.describe()).operations.list.resumes` before relying on `after`.
