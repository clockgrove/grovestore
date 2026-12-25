# S3-compatible services

Each row says what has been shown for a service. `tested` means this package's own tests run the conformance suite against the service. `expected` means no test here has run against the service and nothing known says the adapter fails on it: the evidence names the documentation or report it rests on, or says that support for conditional writes is undocumented, in which case use `conditionalWrites=false` if writes fail. `not working` means a service is known to fail with the default options. Nothing `expected` has been run by this package's tests.

| Service | Status | Conditional writes | Evidence | Date |
| --- | --- | --- | --- | --- |
| AWS S3 | `expected` | yes: `If-None-Match` on `PutObject` and `CompleteMultipartUpload` | AWS documentation (conditional writes, announced August 2024). The adapter is built against it and the offline stub mimics it. Not run against AWS by this package's tests. | 2026-12-22 |
| Cloudflare R2 | `expected` | yes, per the R2 documentation | The release suite (`test/blob-store-r2.integration.test.ts`) runs against a live bucket weekly and before each release. No passing run is recorded here. | 2026-12-22 |
| MinIO | `expected` | yes: `If-None-Match` on `PutObject`, per the MinIO documentation | MinIO documentation. Not run by this package's tests. | 2026-12-22 |
| Supabase Storage | `expected` | unknown; use `conditionalWrites=false` if writes fail 501 | Support for conditional writes is not documented. Not run by this package's tests. | 2026-12-22 |
| Tigris | `expected` | yes: documents `If-None-Match` | Tigris documentation. Not run by this package's tests. | 2026-12-22 |
| Backblaze B2 | `not working` | no: reported to reject `If-None-Match`; use `conditionalWrites=false` | A public report that Proxmox's S3 client fails on it. With `conditionalWrites=false` it is expected to work. Not run by this package's tests. | 2026-12-22 |
| DigitalOcean Spaces | `expected` | unknown; use `conditionalWrites=false` if writes fail | Support for conditional writes is not documented. Not run by this package's tests. | 2026-12-22 |
| Wasabi | `expected` | unknown; use `conditionalWrites=false` if writes fail | Support for conditional writes is not documented. Not run by this package's tests. | 2026-12-22 |
| Hetzner Object Storage | `expected` | yes, unverified: built on Ceph RGW, which supports `If-None-Match` on PUT | Ceph RGW documentation. Not run by this package's tests. | 2026-12-22 |
| Versity Gateway | `tested` | yes | Version 1.12.0, `test/blob-store-s3-versitygw.integration.test.ts`, run by `pnpm test:all` daily and before each release. The check `a second write of the same blob leaves the stored object untouched` shows it. | 2026-12-22 |
| SeaweedFS | `tested` | yes: a held key answers 412 to `PutObject` and `CompleteMultipartUpload` | Version 4.59, `test/blob-store-s3-seaweedfs.integration.test.ts`, run by `pnpm test:all` daily and before each release, as is and with `conditionalWrites=false`. | 2026-12-22 |

Only the `tested` rows are run by this package's tests. To add evidence for another service, run the suite against it with [Check your own S3 endpoint](../recipes/check-your-own-s3-endpoint.md).
