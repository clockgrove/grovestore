# Keep an append-only audit log

The observer is called synchronously and its result is not awaited, so this one chains each write onto a queue and waits for the queue before reading the log. Events never hold credentials, URLs or bytes, so the log is safe to keep.

```ts
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const folder = await mkdtemp(join(tmpdir(), "audit-"));
const logPath = join(folder, "audit.log");
let queue: Promise<void> = Promise.resolve();

try {
  const store = await openBlobStore("memory://audited", {
    observer(event) {
      if (event.phase !== "end") return;
      const { phase, id, durationMs, ...rest } = event;
      const line = `${JSON.stringify({ time: new Date().toISOString(), ...rest })}\n`;
      queue = queue.then(() => appendFile(logPath, line, { flag: "a" }));
    },
  });

  const hash = await store.put("hello");
  await store.get(hash);
  try {
    await store.get("0".repeat(64));
  } catch (error) {
    if (!isStoreError(error)) throw error;
  }

  await queue;
  const rows = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => {
      const { operation, scheme, bytes, outcome, errorKind } = JSON.parse(line);
      return `${operation} ${scheme} ${bytes} ${outcome} ${errorKind ?? "-"}`;
    });
  console.log(rows[0]); // put memory 5 ok -
  console.log(rows[1]); // get memory 5 ok -
  console.log(rows[2]); // get memory 0 failed not_found
} finally {
  await rm(folder, { recursive: true, force: true });
}
```
