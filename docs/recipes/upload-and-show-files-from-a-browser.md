# Upload and show files from a browser

`createFileClient` from `@clockgrove/grovestore/browser` talks to the routes `serveStore` answers, from a page, with no dependency on a framework. It is small: it bundles no store and no adapter.

- **Hashing.** An upload first hashes the file in a Web Worker, a slice at a time, so memory stays flat for a file of any size. Without a worker it hashes on the calling thread, a slice at a time.
- **Skipping bytes.** It then asks the server whether it already holds those bytes (`POST <name>?stored`, which the server answers only with `reuseStored: true`). If it does, the server records the name and no bytes travel. Otherwise the client sends the file with `PUT`.
- **Progress.** `onProgress` receives `{ phase, loaded, total }` for the `hash`, `upload` and `download` phases.
- **Cancel.** A `signal` cancels hashing, the request and a download; the call rejects with the signal's reason.
- **Checked downloads.** A download is hashed as it arrives and compared with the answer's ETag hash. A mismatch fails `hash_mismatch`.
- **Errors.** An error answer becomes a `StoreError` of the server's kind, with `details.status` and, when the server gave one, `details.reason`.

The program runs the server and the client in one process. In a page you pass only `baseUrl: "/files"`; the `fetch` option here stands in for the network so the program runs in Node, where hashing falls back to the calling thread.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import { createFileClient, isStoreError } from "@clockgrove/grovestore/browser";

const handler = serveStore(openFiles(await openBlobStore("memory://browser-files")), {
  basePath: "/files",
  reuseStored: true,
  authorize: (call) => call.request.headers.get("x-user") === "ada",
});

const client = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
  headers: { "x-user": "ada" },
});

const file = new File(["hello from a page"], "hello.txt", { type: "text/plain" });

const first = await client.upload(file, {
  onProgress: (progress) => {
    if (progress.phase === "upload" && progress.loaded === progress.total) {
      console.log("sent", progress.loaded); // sent 17
    }
  },
});
console.log("skipped", first.skipped); // skipped false

const second = await client.upload(file, { name: "copy.txt" });
console.log("skipped", second.skipped); // skipped true

const downloaded = await client.download("copy.txt");
console.log(await downloaded.blob.text()); // hello from a page

const stranger = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
});
try {
  await stranger.list();
} catch (error) {
  if (!isStoreError(error)) throw error;
  console.log(error.kind, error.details?.reason, error.details?.status); // forbidden not_allowed 403
}
```

The second upload sends no bytes: the store already holds them, and naming the hash is enough for the server to link them to `copy.txt`.

To update a page as the upload runs, call `createTransfer(client)` and subscribe to its state. Use `createFileListing(client)` to show the files and call `refresh()` after a successful upload. See [Transfer and listing state](../reference/browser-client.md#transfer-and-listing-state).
