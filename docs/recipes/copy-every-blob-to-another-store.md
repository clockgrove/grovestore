# Copy every blob to another store

Mirror a local folder into a bucket. Each blob streams from one store to the other with no temporary file, so memory stays flat for large blobs and nothing is written to disk. `hasMany` asks the target about every hash in the listing and finds the missing blobs, `runMany` copies them several at a time (eight by default), and `stat` gives `putStream` the size without reading the blob. Both ends verify the hash. To show progress against a total, sum the `size` of each `listEntries()` entry first, where the store offers it.

```ts
import { pathToFileURL } from "node:url";
import { hasMany, openBlobStore, runMany } from "@clockgrove/grovestore";
import type { BlobStore, CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    return id && secret ? { kind: "key", id, secret } : undefined;
  },
};

async function* missingFrom(target: BlobStore, hashes: AsyncIterable<string>) {
  for await (const found of hasMany(target, hashes)) {
    if (!found.ok) throw found.error;
    if (!found.value) yield found.input as string;
  }
}

async function copyAll(source: BlobStore, target: BlobStore): Promise<number> {
  if (!source.list) throw new Error(`${source.uri} cannot list its blobs`);
  let copied = 0;
  for await (const result of runMany(
    missingFrom(target, source.list()),
    async (hash, { signal }) => {
      const { size } = await source.stat(hash, { signal });
      await target.putStream(hash, await source.getStream(hash, { signal }), { size, signal });
    },
  )) {
    if (!result.ok) throw result.error;
    copied++;
  }
  return copied;
}

const local = await openBlobStore(pathToFileURL("media").href);
for (const text of ["one", "two", "three"]) await local.put(text);

const bucket = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  { credentialSources: [fromEnvironment] },
);
console.log(await copyAll(local, bucket)); // 3
console.log(await copyAll(local, bucket)); // 0
```

For small blobs, `await target.put(await source.get(hash))` is the in-memory version.
