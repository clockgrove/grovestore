# Workers and runtimes with no disk

In Cloudflare Workers, turn on the `nodejs_compat` compatibility flag and import `@clockgrove/grovestore`; Wrangler resolves its `workerd` condition to the core. Other disk-free runtimes import `@clockgrove/grovestore/core`.

- The core registers `https`, `memory` and `s3` (bundle the AWS SDK packages with the Worker for `s3`). Pass your own adapters with `adapters: [...]`. `file`, `az` and `gs` are not in it.
- For a Worker's R2 binding (no S3 keys), pass `adapters: [createR2Adapter(env.BUCKET)]` and open `r2://files/uploads`; `createR2Adapter` and `R2BucketBinding` come from `@clockgrove/grovestore`. Blobs use the `s3` layout. A blob is at most 5 GiB, a request body 100 MB (Free, Pro) to 500 MB (Enterprise), and a Worker has 128 MB of memory: `put` holds a `Blob` in memory, so `putStream` large files and serve with `getStream`. There is no `share` or `uploadLink`; use an `s3` store with R2 keys. See [references/cloud-stores.md](cloud-stores.md#r2-binding-in-a-worker).
- Use `put`, `putStream`, `blob(hash)`, `get` and `getStream`. `put` of a stream, `putFile` and `getFile` fail `unsupported` there, with `error.details.operation` naming the method.
- `withStoreFaults`, `runStoreSuite` and `SDK_PACKAGES` are not exported by the core.
