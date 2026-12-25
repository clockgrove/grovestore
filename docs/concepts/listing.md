# Listing

A combined store lists its entries from the main store, not from a copy, unless the app sets `olderList: true`. A copy can lag behind the main store, so its list may miss new blobs or still show blobs that were removed. A sweep built on such a list would remove blobs still in use, and a pass that looks for what changed would skip new ones. So when the main store cannot list, a fallback store throws its error. With `olderList: true` the app accepts the next store's list, which may be older.

A cache folder holds only some blobs, so a cache store always lists from its origin. A tiered store keeps each blob in one of its stores, so it lists both stores, merged, with each hash once.
