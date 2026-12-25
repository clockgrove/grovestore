# What an upload link enforces

An `uploadLink` signs three conditions: the size, no overwrite and the SHA-256. Whether the service holds the uploader to them is the service's behavior, so this table says what is known per service:

| Service | Size | Overwrite | SHA-256 | Evidence |
| --- | --- | --- | --- | --- |
| AWS S3 | enforced (403) | enforced (412) | enforced (400 `BadDigest`) | AWS documentation: conditional writes and checksums. Not run by this package's tests. |
| Cloudflare R2 | expected | expected | expected | Cloudflare's documentation. Not run by this package's tests. |
| Versity Gateway | enforced | enforced | enforced | `test/blob-store-s3-upload-link.integration.test.ts` uploads through a link and sees all three refused. |
| SeaweedFS | enforced | enforced | unknown | The suite's `upload link` check in `test/blob-store-s3-seaweedfs.integration.test.ts`; other bytes untested. |
| Other S3-compatible | unknown | unknown | unknown | A service that ignores `If-None-Match` or the checksum could take an overwrite or other bytes. |

Confirm the bytes before you use them, whichever service you use: read the blob with `get` or a drained `getStream`, which fails `hash_mismatch` on other bytes, and `remove` it on `hash_mismatch`. [Upload links](../concepts/upload-links.md) says how, and [Let a browser upload a blob](../recipes/let-a-browser-upload-a-blob.md) is a runnable program.
