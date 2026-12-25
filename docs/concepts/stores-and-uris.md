# Stores and URIs

A store is a place that holds blobs. You open one by URI, and the URI's scheme picks the adapter that serves it:

| URI | Store |
| --- | --- |
| `file:///srv/media` | a local folder |
| `memory:` | the process's memory |
| `https://cdn.example.com/media` | a web host, read only |
| `az://account/container/media` | an Azure container and prefix |
| `gs://my-bucket/media` | a GCS bucket and prefix |
| `vercel-blob://store_id/media` | a Vercel Blob store and prefix |
| `s3://my-bucket/media?region=us-east-1` | an AWS S3 bucket and prefix |
| `s3://my-bucket/media?endpoint=https://<account>.r2.cloudflarestorage.com` | a Cloudflare R2 bucket |

Each store keeps a blob at `<base>/sha256/<hash>`, so one layout serves every built-in adapter. A scheme with no adapter fails `unknown_scheme`, and the error lists the schemes that are available.

```ts
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("https://cdn.example.com/media");
console.log(store.uri); // https://cdn.example.com/media

try {
  await openBlobStore("nowhere://my-bucket/media");
} catch (error) {
  console.log((error as Error).message); // No store adapter serves "nowhere"; available schemes: az, file, gs, https, memory, s3, vercel-blob
}
```

`openBlobStore` builds a fresh set of adapters on each call. To open many stores with the same adapters and credential sources, build one `StoreRegistry` and call its `open` ([reference](../reference/storeregistry.md)).
