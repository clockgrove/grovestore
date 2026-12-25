# Carry a large upload on after a crash

A `putFile` to a store that resumes uploads (`describe().operations.put.resumes` is `true`: `s3`, `az`, `gs` and `memory`) sends the file in parts and keeps them if the call is aborted or fails. `onResumeToken` gives a token before the first part goes. Keep it anywhere (a file, a database row); it holds no credential. After a crash or a pause, `putFile(path, { resume: token })` checks the parts the store holds against the file and sends only the missing ones.

```ts
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlobStore } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const source = join(dir, "source.bin");
await writeFile(source, new Uint8Array(3000).fill(7));
const store = await openBlobStore("memory://");
console.log((await store.describe()).operations.put.resumes); // true

let token = "";
const pause = new AbortController();
try {
  await store.putFile(source, {
    partSize: 1000,
    signal: pause.signal,
    onResumeToken: (value) => {
      token = value;
      pause.abort();
    },
  });
} catch {
  console.log("paused"); // paused
}

const hash = await store.putFile(source, { resume: token, partSize: 1000 });
console.log((await store.stat(hash)).size); // 3000
```

Pausing is aborting the call's `signal`. A resumable call keeps its parts on abort and on failure, so the token stays good. `partSize` (default 8 MiB) sets the bytes of each part of a new upload; the store raises it to the store's smallest part and to fit its most parts, and a resume uses the size in the token.

On resume:

- A file that changed since the upload began fails `hash_mismatch` with `details.reason` `"changed"`, and nothing is stored under the hash.
- A blob that is already stored resolves its hash, whatever the parts.
- An upload the store no longer has fails `not_found` on `s3`: start again with no `resume`. `gs` and `az` cannot tell a dropped or abandoned upload from one with no part stored yet, so there the resume sends every part again and resolves the hash.
- A token that is not one, or is for another store, fails `invalid_input` with `details.reason` `"token"`.

To give up, `await store.abandonUpload(token)` removes the stored parts and resolves `true`, or `false` where the store cannot remove them (`az` drops them on its own after a week). A store with no resumable uploads (`file`, `https`) has no `abandonUpload`, and `putFile` with `resume` or `onResumeToken` fails `unsupported`. Per-store limits: [Adapters](../adapters.md).
