# Serve blobs through a CDN

Open an `s3`, `az` or `gs` store with `cacheControl=immutable` and every blob it writes carries `Cache-Control: public, max-age=31536000, immutable`, so a CDN in front of the bucket may cache each blob for ever: a blob never changes, because its URL names its hash.

The bucket keeps no type of yours: the store writes every blob as generic bytes (`application/octet-stream` or the service's default), and the type lives in your app's own record, because one blob can have more than one type. The same bytes uploaded as `notes.txt` (`text/plain`) and as `notes.md` (`text/markdown`), or a JSON file served as `application/json` or as `text/plain`, are one blob under one hash, so a type stored on the object would be whichever upload came last.

```ts
import { openBlobStore } from "@clockgrove/grovestore";
import type { CredentialSource } from "@clockgrove/grovestore";

const fromEnvironment: CredentialSource = {
  name: "environment",
  resolve: async () => {
    const id = process.env.R2_ACCESS_KEY_ID;
    const secret = process.env.R2_SECRET_ACCESS_KEY;
    if (!id || !secret) return undefined;
    return { kind: "key", id, secret };
  },
};

const store = await openBlobStore(
  `s3://${process.env.R2_BUCKET}/media?endpoint=https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com&cacheControl=immutable`,
  { credentialSources: [fromEnvironment] },
);

// The app's own records: the hash locates the bytes, the record holds the type and the name.
const records = new Map<string, { hash: string; type: string; name: string }>();
const bytes = new TextEncoder().encode("# Notes\n\nSame bytes, two types.\n");
records.set("1", { hash: await store.put(bytes), type: "text/plain", name: "notes.txt" });
records.set("2", { hash: await store.put(bytes), type: "text/markdown", name: "notes.md" });
console.log(records.get("1")?.hash === records.get("2")?.hash); // true

async function serve(id: string): Promise<Response> {
  const record = records.get(id);
  if (!record) return new Response("not found", { status: 404 });
  return new Response(await store.getStream(record.hash), {
    headers: {
      "content-type": record.type,
      // A record's hash and type never change, so the CDN may cache this route per record URL.
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="${record.name}"`,
    },
  });
}

const first = await serve("1");
console.log(first.status, first.headers.get("content-type")); // 200 text/plain
const second = await serve("2");
console.log(second.status, second.headers.get("content-type")); // 200 text/markdown
console.log((await second.text()).split("\n")[0]); // # Notes
```

Put the CDN in front of the app's `/files/<id>` route: it caches one response per record URL, with that record's type. Or point it straight at the bucket for the raw bytes at `<base>/sha256/<hash>`: they are served with the stored generic type and cached for ever by the header. For an upload you do not control, keep `attachment` and `nosniff`: see [Untrusted uploads](../concepts/share-a-blob.md).

## Blobs stored before the option

Blobs written before you add the option stay as they are: the store never rewrites the headers of a blob it holds, and a `put` of such a blob, with `refresh` too, keeps the headers the object has (`s3` refresh copies them; `az` and `gs` refresh touch only metadata). A CDN therefore caches them by its own default rule. To give them the header, either have the CDN apply its own caching rule to the `<prefix>/sha256/` path, or set `Cache-Control` on those objects with the provider's own tools. On `gs`: `gcloud storage objects update gs://my-bucket/media/sha256/** --cache-control="public, max-age=31536000, immutable"`. On `s3`, a `CopyObject` of each object onto itself with `MetadataDirective: REPLACE` and `CacheControl`; on `az`, Set Blob Properties with `x-ms-blob-cache-control`. Both replace every header they set, so send the object's current `Content-Type` (and any other header it has) with the new `Cache-Control`, or it is lost.
