# Bring in a bucket's files by name

An app that already keeps files in a bucket or folder can move to GroveStore without uploading them again. `importOriginals` reads each file once to hash it, copies it inside the store, and makes an entry named after its key. This program does it on a `file:` store; on a bucket the same calls work with `s3://`, `az://` or `gs://`. Costs: [Bring in files already in the bucket](../concepts/bring-in-files-already-in-the-bucket.md).

```ts
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const root = await mkdtemp(join(tmpdir(), "grovestore-"));
await mkdir(join(root, "photos"));
await writeFile(join(root, "photos", "a.txt"), "first");
await writeFile(join(root, "photos", "b.txt"), "second");

const store = await openBlobStore(`file://${root}`);
const files = openFiles(store);

const plan = await Array.fromAsync(files.importOriginals({ prefix: "photos/", dryRun: true }));
console.log(plan.map((finding) => finding.key).sort()); // [ 'photos/a.txt', 'photos/b.txt' ]
console.log((await Array.fromAsync(files.find({ prefix: "photos/" }))).length); // 0

const findings = await Array.fromAsync(files.importOriginals({ prefix: "photos/" }));
console.log(findings.map((finding) => finding.kind).join(", ")); // imported, imported

for await (const entry of files.find({ prefix: "photos/" })) {
  const original = await readFile(join(root, entry.name as string));
  const stored = await store.blob(entry.hash).bytes();
  if (Buffer.from(original).equals(Buffer.from(stored))) await rm(join(root, entry.name as string));
}
console.log((await readdir(join(root, "photos"))).length); // 0
```

Findings arrive as each file finishes, not in key order, so the program sorts the plan before printing it.

Check each entry before removing its original: the program reads the blob back by its hash (the store verifies it) and compares it with the original, then removes that original only when they match. A bucket's originals are never removed by GroveStore: after the same check, delete the checked keys with the provider's own tools or SDK.

Once named, a file is stored under its hash (`sha256/<hash>` under the store's prefix), so after the originals are removed it is no longer at its old key for any tool that reads the bucket directly: CDN paths, other apps, the console. Read it by name through `openFiles`.

A rerun after an interruption skips the files that finished (`skipped`, with the entry's id). A `changed` or `failed` file was not named; run again to retry it.
