# Pass a blob between tools

One tool stores a blob and hands another a [blob reference](../concepts/blob-references.md): JSON text with the hash, size, content type and store. The receiver checks the store against the list it was configured to open before it opens anything, then checks the hash and the size.

```ts
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore, parseHash } from "@clockgrove/grovestore";

async function send(): Promise<void> {
  const store = await openBlobStore(pathToFileURL("outbox").href);
  const bytes = new TextEncoder().encode("hello");
  const hash = await store.put(bytes);
  const reference = {
    hash: `sha256:${hash}`,
    size: bytes.length,
    contentType: "text/plain",
    store: store.uri,
  };
  await writeFile("reference.json", JSON.stringify(reference));
}

async function receive(text: string, allowed: string[]): Promise<Uint8Array> {
  const ref = JSON.parse(text);
  if (
    typeof ref.hash !== "string" ||
    typeof ref.size !== "number" ||
    typeof ref.contentType !== "string" ||
    typeof ref.store !== "string"
  ) {
    throw new Error("not a blob reference");
  }
  if (!allowed.includes(new URL(ref.store).href))
    throw new Error(`store not on the list: ${ref.store}`);
  const store = await openBlobStore(ref.store);
  const bytes = await store.get(parseHash(ref.hash));
  if (bytes.length !== ref.size) throw new Error("size differs from the reference");
  return bytes;
}

await send();
const text = await readFile("reference.json", "utf8");
const allowed = [pathToFileURL("outbox").href];

console.log(new TextDecoder().decode(await receive(text, allowed))); // hello

const elsewhere = JSON.stringify({ ...JSON.parse(text), store: "s3://someone-elses-bucket/media" });
try {
  await receive(elsewhere, allowed);
} catch (error) {
  console.log((error as Error).message); // store not on the list: s3://someone-elses-bucket/media
}

try {
  await receive(JSON.stringify({ ...JSON.parse(text), hash: "sha256:nope" }), allowed);
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind); // invalid_input
}
```

The reference grants nothing: the receiver opens the store with its own credential sources, so a store it may not open stays closed whatever the reference says.
