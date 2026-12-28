# Accept uploads and serve them over HTTP

A request body has no known hash, so it goes through a temporary file (`put(Readable.toWeb(req), { maxSize })` does this for you):

```ts
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore(pathToFileURL("media").href);

async function save(req: IncomingMessage) {
  const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
  const hash = await store.put(body, { maxSize: 10 * 1024 ** 3 });
  const { size } = await store.blob(hash).stat();
  return { hash, size }; // save both with the file name
}

async function send(record: { hash: string; size: number }, res: ServerResponse) {
  const body = await store.getStream(record.hash); // before any header, so a failure can be a 404
  res.setHeader("Content-Length", record.size);
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", "attachment");
  await pipeline(body, res);
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "POST") res.end(JSON.stringify(await save(req)));
    else await send({ hash: String(req.url).slice(1), size: 5 }, res);
  } catch (error) {
    if (res.headersSent) return res.destroy();
    res.statusCode = isStoreError(error) && error.kind === "not_found" ? 404 : 500;
    res.end();
  }
});
await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const answer = await fetch(base, { method: "POST", body: "hello" });
const saved = (await answer.json()) as { hash: string; size: number };
console.log(saved.size); // 5
console.log(await (await fetch(`${base}/${saved.hash}`)).text()); // hello
console.log((await fetch(`${base}/${"0".repeat(64)}`)).status); // 404
server.close();
```

- The temporary folder needs disk space for every upload in progress. `/tmp` is memory on some systems; `TMPDIR` or `tempDir` moves it. `maxSize` stops an upload that runs past a cap, as it fails `invalid_input` before the disk fills.
- Send the saved size as `Content-Length`. The store holds back the last chunk until the hash checks out, so a damaged blob then reaches the client as a broken download, not a complete one.
- Serve files from untrusted users as attachments, as here, so that an HTML or SVG file does not run on your site.

## Serve a store as a handler

`serveStore(store or files, { authorize })` returns a `(request: Request) => Promise<Response>` for Next.js (`export const GET = handler` and the other methods in `app/files/[...path]/route.ts`), Hono (`app.all("/files/*", (c) => handler(c.req.raw))`), Express (bridge Node's request to a web `Request`, mounted before any body parser) and Cloudflare Workers (`{ fetch: handler }`). `authorize` is required and called for every operation (`get`, `list`, `put`, `remove`); return `false` to refuse or `true` or `{ prefix, maxSize, contentTypes }` to allow with limits. Supply `maxSize` as a non-negative safe integer in bytes. An invalid limit returns 500 and reports a `TypeError` to `onError`. An upload above a valid limit returns 413. Like `withRules`’s `types`, `contentTypes` accepts `type/subtype` and `type/*` and ignores case, surrounding whitespace and parameters. An invalid list returns 400 and sends the original error to `onError`. An upload with a missing or unlisted type fails 415. Changes from another origin are refused unless `origins` lists it; downloads are attachments by default. With `uploadSecret` and an `s3` store, a browser can send a large file straight to the bucket (`POST ?upload`, `PUT` to the link, `POST ?complete`), and the entry is made only after the server has checked size and hash. Error answers are `{ "error": { "kind", "reason"? } }` and hold no credential or path. Details: [Serve files over HTTP](https://github.com/clockgrove/grovestore/blob/main/docs/recipes/serve-files-over-http.md) and [serveStore](https://github.com/clockgrove/grovestore/blob/main/docs/reference/servestore.md).
