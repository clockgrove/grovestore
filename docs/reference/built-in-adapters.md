# Built-in adapters

| Export | Kind | What it is |
| --- | --- | --- |
| `fileAdapter` | adapter | The built-in `file` adapter |
| `httpsAdapter` | adapter | The built-in `https` adapter |
| `memoryAdapter` | adapter | The built-in `memory` adapter |
| `azAdapter` | adapter | The built-in `az` adapter |
| `gsAdapter` | adapter | The built-in `gs` adapter |
| `s3Adapter` | adapter | The built-in `s3` adapter |
| `vercelBlobAdapter` | adapter | The built-in `vercel-blob` adapter |
| `createS3Adapter` | function | Builds an `s3` adapter with a custom SDK request handler |
| `createR2Adapter` | function | Builds an `r2` adapter over a Worker's R2 binding (`R2BucketBinding`) |

Types: `R2BucketBinding`.

| Export | Scheme | Details |
| --- | --- | --- |
| `fileAdapter` | `file` | [file](../adapters/file.md) |
| `httpsAdapter` | `https` | [https](../adapters/https.md) |
| `memoryAdapter` | `memory` | An in-process store: each open is a new, empty store |
| `azAdapter` | `az` | [Azure Blob](../adapters/azure.md) |
| `gsAdapter` | `gs` | [Google Cloud Storage](../adapters/google-cloud.md) |
| `s3Adapter`, `createS3Adapter(options)` | `s3` | [s3](../adapters/s3.md) |
| `createR2Adapter(bucket)` | `r2` | [r2](../adapters/r2.md) |
| `vercelBlobAdapter` | `vercel-blob` | [Vercel Blob](../adapters/vercel-blob.md) |

`file`, `s3`, `az` and `gs` offer `importOriginals`; `memory`, `https`, `vercel-blob` and `r2` do not, and it fails `unsupported` there.

`createS3Adapter({ requestHandler })` takes an AWS SDK request handler and returns an `s3` adapter that sends through it. All but `createR2Adapter` are registered by default (`r2` needs a binding, so pass `createR2Adapter(env.BUCKET)` in `adapters`); you need the others only to build a `StoreRegistry` with `builtIns: false`, to wrap one with `withStoreFaults`, or to run `runStoreSuite` against one.
