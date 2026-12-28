# What each call costs

Requests per call, where a page is up to 1000 keys:

| Call | Requests |
| --- | --- |
| `get` | 1 |
| `latest` | 2: one listing, one read |
| `withHash` | 1 listing per page |
| `byName`, `find` | 1 listing per page, plus 1 read per match |
| `remove` | 5: one read, one write, three deletes |
| `erase` | 5 as `remove`, plus a marker listing per page and a conditional delete if unshared. At zero add a write identity lookup and a read per listed marker up to the first live one |
| `put` | the blob put and 2 writes (and `remove`'s 5 with `replaces`) |
| `sweep` | listings only: about (blobs + markers) / 1000 list requests, plus one delete per removal |

One import costs, per original:

- a listing request per 1000 keys, shared by those keys;
- one record read, or two for a key already finished (the import record and its entry);
- one full read of its bytes, which is the download or egress, to hash them;
- one copy inside the store, with no upload, billed as a write or copy request: on `s3` a HEAD as well, and over 5 GiB a multipart copy of one request per GiB plus two to start and complete it, on `az` the copy and two property writes, on `gs` a metadata read;
- three small record writes: the marker, the import record and the entry.

Each file is held twice, the original and the blob under `sha256/`, until you remove the originals, plus the small records. A dry run costs the listing and the record reads only.

`find` by prefix or pattern lists everything under the literal prefix before the first wildcard, so give it a long one. When the last part of that prefix could begin a device name (`a`, `co`, `lpt1`), it is two listings, one for each encoded form. A store of 10 million entries and files takes about 20,000 list requests per full sweep.

On S3, R2 and Vercel Blob, `sweep({ delete: true })` finishes listing blobs and markers in the requested range before deleting anything. It holds one candidate per finding in memory. Use `from` and `before` to limit the range. On S3, both a deleting sweep and a mirror also list each candidate blob by key to check its write identity before the first deletion. On general-purpose S3 buckets they also send a HEAD immediately before each guarded blob deletion to check for a refresh. An incomplete page without a usable continuation fails with `unavailable`.

On a `file` store a listing is a walk of folders, not a request: the markers fan out as `metadata/hashes/<2 hex>/<2 hex>/<hash>/`, so a page reads folders of at most 256 names plus one folder per hash it passes, and a sweep holds no more than one page and those folders in memory. Its time grows with the number of hashes, one folder read each: about 0.2 ms per hash on a local disk, so about 3 minutes per million. A name with many entries is one folder, read whole for each page of `byName` or `latest` on it.

Use a database instead when you need queries other than by name, prefix, pattern and hash, transactions across entries, frequent sweeps of very large stores, or a name that must be unique.
