# serveStore

| Export | Kind | What it is |
| --- | --- | --- |
| `serveStore` | function | Turns a store or its files into a `Request` to `Response` handler that refuses every call `authorize` does not allow |

Types: `Authorize`, `ServeCall`, `ServeGrant`, `ServeOperation`, `ServeOptions`.

`serveStore(target: BlobStore | FileStore, options: ServeOptions): (request: Request) => Promise<Response>` turns a store (keys are hashes) or a `FileStore` from `openFiles` (keys are names) into a handler for download, list, upload and remove. It throws `invalid_input` for a missing `authorize`, a `target` that is neither, a bad `uploadExpiresInS` or an `uploadSecret` under 32 bytes. Recipes for Next.js, Hono, Express and Cloudflare Workers: [Serve files over HTTP](../recipes/serve-files-over-http.md). The ideas: [Serve a store over HTTP](../concepts/serve-a-store-over-http.md).

| Option | Meaning |
| --- | --- |
| `authorize` | Required `Authorize` function, called for every operation |
| `basePath` | The path the routes sit under; default `"/"`. A request outside it fails 404 `not_found` |
| `origins` | Other origins (such as `https://app.example`) allowed to make changes and to read answers; the request's own origin is always allowed |
| `disposition` | `"attachment"` (default) or `"inline"` for downloads |
| `uploadSecret` | A string or `Uint8Array` of at least 32 bytes that signs completion tokens; direct uploads need it |
| `uploadExpiresInS` | How long an upload link lasts, in seconds; a positive integer, default 900 |
| `reuseStored` | `true` lets `POST <name>?stored` link bytes the store already holds to a name; default `false`, which answers 501 `no_reuse` |
| `onError` | Called with the original error of every store failure, invalid grant content type list and 5xx answer. Errors it throws are ignored |

## Routes

A path under `basePath` is a name (files) or a hash (blobs), split on `/` and percent-decoded; a bad encoding fails 400 `bad_encoding`.

| Request | Does | Success |
| --- | --- | --- |
| `GET <name>`, `HEAD <name>` | Download; files read the newest entry of the name. A compressed entry downloads as its original bytes, with the original's hash as `ETag` and its size, whole: no range | 200, 206 for a range, 304 |
| `GET <base>/?prefix=&limit=` | List files (`{ entries, truncated }`, entries are `FileEntry`) or hashes (`{ hash }`); `limit` is 1 to 1000, default 1000 | 200 |
| `PUT <name>` | Upload the body. A blob store needs `Content-Length` (else 411 `length_required`) and checks the hash in the path; files take `Content-Type` as the entry's type | 201 with the `FileEntry`, or `{ hash, size }` for blobs |
| `DELETE <name>` | Remove: `{ removed }`, the count of entries removed (files) or a boolean (blobs) | 200 |
| `POST <name>?upload` | Start a direct upload ([Direct uploads](direct-uploads.md)) | 200 |
| `POST <name>?complete` | Finish a direct upload | 201 (files) or 200 (blobs) |
| `POST <name>?stored` | Link bytes the store holds: JSON `{ hash, size, contentType? }`, authorized as `put`. Needs `reuseStored`; fails 404 `not_found` when the store does not hold the hash at that size | 201 with the `FileEntry`, or 200 `{ hash, size }` for blobs |
| `OPTIONS` | Answers 204 for a listed origin; otherwise 405 | 204 |

Any other method or `POST` form fails 405 `method_not_allowed` with an `allow` header.

## authorize and grants

`authorize(call)` returns, or resolves to, `false`, `null` or `undefined` to refuse (403 `forbidden`, reason `not_allowed`), `true` to allow, or a `ServeGrant` to allow with limits. Throwing a `StoreError` of kind `unauthenticated` answers 401 `unauthenticated`, and of kind `forbidden` answers 403 as a refusal; any other error answers 500 `internal`.

`ServeCall` is `{ operation, name, request, size?, contentType? }`. `operation` is `"get"` (also for `HEAD`), `"list"`, `"put"` (an upload, a direct upload start and its completion) or `"remove"`. `name` is the name or hash, or for `list` the asked prefix (`""` for none). `size` is the declared size of an upload and `contentType` its declared type. `ServeGrant` is `{ prefix?, maxSize?, contentTypes? }`:

- `prefix`: every name must start with it, else 403 `outside_prefix`. A list is cut to the prefix; a list that asks for a prefix outside it fails 403 `outside_prefix`.
- `maxSize` must be a non-negative safe integer in bytes. An invalid limit on any grant returns 500 `internal` and sends a `TypeError` naming `maxSize` to `onError`. A declared size above a valid limit fails 413 `invalid_input`, reason `too_large`. A body without a declared length is counted as it arrives and fails the same way once it passes the limit.
- `contentTypes`: media types (`type/subtype` or `type/*`, case, surrounding whitespace and parameters ignored). An invalid entry in a grant returned by `authorize` fails 400 `invalid_input`. An upload with another type, or none, fails 415 `invalid_input`, reason `type_not_allowed`.

## Origins

A `PUT`, `POST` or `DELETE` whose `Origin` header is neither the request's own origin nor in `origins` fails 403 `forbidden`, reason `cross_origin`. Without `Origin`, a `Sec-Fetch-Site` of `cross-site` or `same-site` is refused the same way. A response to a listed origin carries `access-control-allow-origin` for it, `vary: Origin` and `access-control-expose-headers`; an `OPTIONS` call from it also gets the allowed methods and headers.

## Download headers

A download carries `content-type` (the entry's type, else `application/octet-stream`), `content-disposition` (`attachment` with the file's last name part as `filename`, or what `disposition` says), `x-content-type-options: nosniff` and `content-security-policy: sandbox`. Files answer `cache-control: private, no-cache`; blobs answer `private, max-age=31536000, immutable`, since a hash never changes.

## Range, ETag and If-None-Match

The `ETag` is the hash in quotes. `If-None-Match` with that tag, a weak form of it or `*` answers 304 with no body. `Accept-Ranges: bytes` is set, and a `Range` of one range (`bytes=a-b`, `bytes=a-` or `bytes=-n`) answers 206 with `Content-Range` when the store has `getRangeUnverified`; a range past the end fails 416 `invalid_input`, reason `range_not_satisfiable`, with `content-range: bytes */<size>`. `If-Range` with another value, a multiple range or a malformed one answers the whole blob. A range read is not checked against the hash; only a whole read is. `HEAD` answers the headers and `content-length` with no body.

## Errors

An error answer is JSON, `{ "error": { "kind", "reason"? } }`, with `cache-control: private, no-store`. The `kind` is a `StoreErrorKind` or `internal`; `reason` is a short lowercase code. The answer never holds a message, a credential, a bucket name or a local path; `onError` receives the original error for your log.

| Status | kind | When |
| --- | --- | --- |
| 400 | `invalid_input` | An invalid grant content type list or a bad request. Request reasons include `bad_encoding`, `bad_length`, `bad_body`, `bad_size`, `bad_content_type`, `bad_limit`, or a store's own |
| 401 | `unauthenticated` | `authorize` threw `unauthenticated` |
| 403 | `forbidden` | Reasons `not_allowed`, `outside_prefix`, `cross_origin`, `bad_token` |
| 404 | `not_found` | A missing name or hash, or a path outside `basePath` |
| 405 | `invalid_input` | Reason `method_not_allowed` |
| 411 | `invalid_input` | Reason `length_required` |
| 413 | `invalid_input` | Reason `too_large` |
| 415 | `invalid_input` | Reason `type_not_allowed` |
| 416 | `invalid_input` | Reason `range_not_satisfiable` |
| 422 | `hash_mismatch` | The bytes do not match the hash |
| 500 | `internal`, `unknown_scheme` | An error that is not a store error, or an unknown scheme |
| 501 | `unsupported` | The store cannot do it; reasons `no_upload_link`, `already_stored`, `no_reuse` |
| 502 | `unauthenticated`, `forbidden`, `credential_failed`, `expired` | The handler's own credential to the store failed |
| 503 | `unavailable` | The store could not be reached |
