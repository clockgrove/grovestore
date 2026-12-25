# Download a set of files as one ZIP

`files.zip` streams named files, or blobs by hash, as one ZIP with one blob open at a time, so a large set costs no more memory than a small one. Hand the stream to a `Response`; a compressed file named by its name is unpacked into the archive, while a hash goes in as the stored bytes.

```ts
import { openBlobStore, openFiles } from "@clockgrove/grovestore";

const files = openFiles(await openBlobStore("memory:"));
await files.put("first", { name: "report/a.txt" });
await files.put("second", { name: "report/b.txt", compress: true });

const response = new Response(
  files.zip(["report/a.txt", { name: "report/b.txt", path: "b.txt" }]),
  {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": 'attachment; filename="report.zip"',
    },
  },
);
console.log(response.headers.get("Content-Type")); // application/zip
console.log((await response.blob()).size > 0); // true
```

A name with no entry errors the stream with `not_found` after the headers are sent, so check the names first when the client must see a status code.
