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

The second upload sends no bytes: the store already holds them, and naming the hash is enough for the server to link them to `copy.txt`. The three frameworks below wrap the same client; each entry point also re-exports everything from the `browser` entry point.

## React

```sh
npm install react@^19.3.1
```

`useFileTransfer(client)` returns `{ state, upload, download, cancel, reset }`, and unmounting cancels a running transfer. `useFileListing(client, { prefix, limit })` returns the listing and a `refresh`. A component calls `upload(event.target.files[0])` from an input's `onChange` and reads `state.progress` to draw a bar. The program renders on the server, where the state is `idle`.

```ts
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createFileClient, useFileTransfer } from "@clockgrove/grovestore/react";

const client = createFileClient({ baseUrl: "http://localhost/files" });

function Uploader() {
  const { state } = useFileTransfer(client);
  return createElement("p", null, state.status);
}

console.log(renderToString(createElement(Uploader))); // <p>idle</p>
```

## Vue

```sh
npm install vue@^3.5.48
```

`useFileTransfer(client)` returns the same members with `state` as a read-only ref, and stopping the surrounding effect scope, such as an unmounted component, cancels the transfer. `useFileListing` returns `{ state, refresh }`.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import { createFileClient, useFileTransfer } from "@clockgrove/grovestore/vue";
import { effectScope } from "vue";

const handler = serveStore(openFiles(await openBlobStore("memory://vue-files")), {
  basePath: "/files",
  authorize: () => true,
});
const client = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
});

const scope = effectScope();
const transfer = scope.run(() => useFileTransfer(client))!;
console.log(transfer.state.value.status); // idle

await transfer.upload(new File(["vue"], "vue.txt", { type: "text/plain" }));
console.log(transfer.state.value.status); // done
scope.stop();
```

## Svelte

```sh
npm install svelte@^5.63.0
```

`fileTransfer(client)` is a Svelte store of the transfer with `upload`, `download`, `cancel` and `reset`; in a component write `$transfer.status`. `fileListing(client, options)` is a store of the list with `refresh`.

```ts
import { openBlobStore, openFiles, serveStore } from "@clockgrove/grovestore";
import { createFileClient, fileTransfer } from "@clockgrove/grovestore/svelte";
import { get } from "svelte/store";

const handler = serveStore(openFiles(await openBlobStore("memory://svelte-files")), {
  basePath: "/files",
  authorize: () => true,
});
const client = createFileClient({
  baseUrl: "http://localhost/files",
  fetch: (input, init) => handler(new Request(input, init)),
});

const transfer = fileTransfer(client);
console.log(get(transfer).status); // idle

await transfer.upload(new File(["svelte"], "svelte.txt", { type: "text/plain" }));
console.log(get(transfer).status); // done
```
