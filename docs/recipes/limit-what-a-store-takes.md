# Limit what a store takes

`withRules` wraps a store with the rules an app sets once. Each refusal is a `RuleError` whose `rule` names what failed, and nothing is stored. This program limits size, type and name, and adds a check:

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isRuleError, openBlobStore, openFiles, withRules } from "@clockgrove/grovestore";

const dir = await mkdtemp(join(tmpdir(), "grovestore-"));
const inner = await openBlobStore(pathToFileURL(dir).href);
const store = withRules(inner, {
  maxSize: 1024,
  types: ["image/*", "text/plain"],
  names: /^[a-z0-9-]+\.(png|txt)$/,
  checks: [(file) => file.size > 0],
});

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return "stored";
  } catch (error) {
    if (!isRuleError(error)) throw error;
    return error.rule;
  }
}

const note = new TextEncoder().encode("a short note");
console.log(await refusal(store.put(note, { contentType: "text/plain" }))); // stored
console.log(await refusal(store.put(new Uint8Array(2048), { contentType: "text/plain" }))); // size
console.log(await refusal(store.put(note, { contentType: "application/zip" }))); // type
console.log(await refusal(store.put(new Uint8Array(0), { contentType: "text/plain" }))); // check

const files = openFiles(store);
console.log(await refusal(files.put(note, { name: "notes.txt", contentType: "text/plain" }))); // stored
console.log(await refusal(files.put(note, { name: "Notes.TXT", contentType: "text/plain" }))); // name
```

The type check and the checks read the content after it is hashed and before any byte reaches the store, so a stream waits in `put`'s temporary file and memory stays flat. The type used is the claimed one when the bytes agree with it, and the detected one when they do not; add `matchType: true` to refuse a claim the bytes contradict. A store with `maxLinkLifeS` refuses a longer `share` or `uploadLink`, and `forceDownload: true` makes every share link `attachment`. [Rules](../reference/rules.md) lists every option.
