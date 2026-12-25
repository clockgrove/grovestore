# Two stores in step

`syncStores(source, target)` copies the blobs and named files that `target` lacks. A file the target already has by hash is skipped, so a second run plans nothing. Pass `dryRun: true` to see the plan first, and `mirror: true` to also remove what the source lacks. See [Keeping two stores in step](../reference/keeping-two-stores-in-step.md).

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
