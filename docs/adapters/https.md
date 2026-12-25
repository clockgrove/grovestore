# https: a web host, read only

`https://cdn.example.com/media` reads each blob from `https://cdn.example.com/media/sha256/<hash>`.

| Aspect | Behavior |
| --- | --- |
| Operations | `get` (a GET) and `has` (a HEAD). Every write fails `unsupported`; `list`, `remove`, `share` and `uploadLink` are absent. |
| Resumes | None: `putFile` with `resume` or `onResumeToken` fails `unsupported`, as every write does. |
| Credentials | Never asks for one and never sends one. Identity is `anonymous`, `auth` is `none`. |
| Redirects | Followed by the adapter, up to 20 hops, to any `https` URL on any host. A redirect to another scheme is refused ([below](#reading-from-a-host-you-do-not-fully-trust)). |
| Status codes | 200 is the blob. 404 or 410 is `not_found` (`has` answers `false`). 401 is `unauthenticated`. 403 is `forbidden`. Any other status, or a network failure, is `unavailable` with `details.status` and `details.url`. |
| Streams | `getStream` streams the response body as it arrives and verifies it; an error status fails before a stream is returned. `get` collects the body. |
| Range reads | `getRangeUnverified` sends `Range: bytes=a-b`. A 206 is used as sent; a 200 means the server ignored the range, so the store skips and trims the whole body; a 416 is an empty range. |
| URI | A username, password, query or fragment fails `invalid_input`. A trailing `/` is ignored. |
| Transport | The `fetch` option of `openBlobStore` or `StoreRegistry` replaces the global `fetch`, for tests or a proxy. |

`stat` sends a HEAD and reports `Content-Length` as `size`, and `Last-Modified` as `modifiedAt` when the host sends it. A host that sends no `Content-Length` makes `stat` fail `unsupported`.

Any static host or CDN that serves the `<base>/sha256/<hash>` layout works, including a public bucket URL in front of a store written through `s3://`.

## Reading from a host you do not fully trust

The adapter calls `fetch` with `redirect: "manual"` and follows redirects itself, up to 20 hops. A redirect to another `https` URL, on any host, is followed. A redirect whose target is not `https` (`http`, `file`, anything else) fails `unavailable` with `details.status` (the redirect status), `details.url` (the blob URL asked for) and `details.location` (the refused target, without credentials, query or fragment); the message names the refused scheme. More than 20 hops also fails `unavailable`. A `fetch` you pass in options receives `redirect: "manual"`; one that follows redirects on its own bypasses this check.

`maxGetBytes` limits what `get` reads into memory, on every store:

- `openBlobStore(uri, { maxGetBytes })` and `new StoreRegistry({ maxGetBytes })` take a positive safe integer; anything else fails `invalid_input` when the registry is built. Unset means no limit.
- A blob larger than the limit fails `unsupported` with `details.operation` (`"get"`), `details.hash` and `details.maxGetBytes`, as soon as more than that many bytes have arrived. The rest is not read: the read is cancelled.
- An `https` host whose `Content-Length` already says more fails before the body is read.
- An adapter without its own `getStream` hands back the whole blob from `get` first, so there the limit only stops the bytes being returned.
- `getStream`, `getFile` and `getRangeUnverified` are not limited, because they do not hold the blob in memory. Use them for big blobs.

What stays your job:

- GroveStore checks only the scheme of a redirect, not where it points. Blocking internal or private addresses is yours: loopback, private ranges, link-local metadata addresses such as 169.254.169.254, an `https` redirect or URI that points to them, and DNS that resolves to them. Pass a `fetch` of your own that refuses them, or apply a network policy.
- Choosing the host in the store URI.
- Limiting the bytes of `getStream` and `getFile`: count them, or pass a `signal`.
- TLS trust, which is the platform's CA store.
