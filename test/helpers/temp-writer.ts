import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openFileRoot } from "../../src/blob-store-file.ts";
import { StoreRegistry } from "../../src/blob-store.ts";
import { sha256Hex } from "../../src/sha256.ts";

/** Starts an upload that never ends, prints "started" once its temporary file exists, and lives until killed. */
const [root, age] = process.argv.slice(2) as [string, string];
const staleTempMs = Number(age);
const store = await new StoreRegistry({ builtIns: false })
  .registerAdapter({ scheme: "file", open: () => openFileRoot(root, { staleTempMs }) })
  .open(pathToFileURL(root).href);

const source = new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(new TextEncoder().encode("first chunk"));
  },
});
store
  .putStream(sha256Hex(new TextEncoder().encode("never finished")), source, { size: 1000 })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });

for (;;) {
  const names = await readdir(join(root, "sha256")).catch(() => []);
  if (names.some((name) => name.endsWith(".tmp"))) break;
  await new Promise((done) => setTimeout(done, 20));
}
process.stdout.write("started\n");
setInterval(() => {}, 1 << 30);
