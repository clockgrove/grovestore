# Collect what several subagents saved under one name

Each subagent saves its result as `reports/summary.md`. No save replaces another, so the reader lists them all with `byName` and reads each by id. It does not ask for the latest: with writers running at once, "latest" would drop all but one result. Each writer keeps the `id` that `put` returned.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const files = openFiles(store);

const subagents = ["north", "south", "east"];
await Promise.all(
  subagents.map((area) =>
    files.put(`summary of ${area}`, {
      name: "reports/summary.md",
      contentType: "text/markdown",
      metadata: { area },
    }),
  ),
);

const saved = await Array.fromAsync(files.byName("reports/summary.md"));
const texts: string[] = [];
for (const { id } of saved) {
  const entry = await files.get(id);
  texts.push(await store.blob(entry.hash).text());
}
console.log(saved.length); // 3
console.log(texts.sort().join(", ")); // summary of east, summary of north, summary of south
```
