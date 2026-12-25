# Serve a store over HTTP

`serveStore` turns a store, or the files of `openFiles`, into a `Request` to `Response` handler that Next.js, Hono, Express and Cloudflare Workers can call. The handler is open to nobody until you say so:

- **Refused by default.** Every operation passes the `authorize` function you write first, and a refusal is 403. It can limit names to a prefix, set a size limit and list the media types an upload may have.
- **Origins.** A change from another origin is refused unless you list the origin.
- **Attachments.** A download is an attachment with `nosniff` and a sandboxing policy, so a stored web page cannot run on your origin.
- **Nothing sensitive in errors.** An error answer carries the error kind and a short reason. A credential, a bucket name and a local path stay in your `onError` log.
- **The bucket gets large files.** Where the store supports it, a browser sends a large file straight to the bucket, and the server adds the entry only after it has checked the stored size and hash.

A browser upload can skip the bytes. With `reuseStored: true`, the client of `@clockgrove/grovestore/browser` hashes the file, names the hash in `POST <name>?stored` and, when the store already holds those bytes at that size, the server records the name and no bytes travel. The option is off by default because naming a hash is enough to link those bytes: a caller who learns a hash can give it a name of their own, so turn it on only where `authorize` already lets that caller write, and see [Upload and show files from a browser](../recipes/upload-and-show-files-from-a-browser.md).

A download answers `Range`, `ETag` (the hash) and `If-None-Match`. The recipes run it on each host: [Serve files over HTTP](../recipes/serve-files-over-http.md). Every option and status: [serveStore](../reference/servestore.md).
