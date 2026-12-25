# memory: one process's memory

Every `memory:` URI opens a new, empty store held in the process's memory. The rest of the URI is ignored (`memory:` and `memory://x` behave alike). Two opened stores share nothing, even from the same URI, and nothing outlives the store object.

| Aspect | Behavior |
| --- | --- |
| Operations | `put`, `get`, `has`, `list`, `remove`, with `stat`, streams, range reads, `listEntries` and `removeIf`. `share` and `uploadLink` are absent. |
| Auth | `local`, identity `process`. It needs no credential. |
| Copies | It copies bytes on `put` and on every read, so changing a buffer after `put`, or one `get` returned, does not change the stored blob. |
| Resumes | `putFile` resumes from a token (parts of at least 1 byte, up to 10 000) and `abandonUpload` removes the parts. Parts live only as long as the store object. |
| Writes | Storing a blob the store already holds makes its write time current, as `file` does. |
| Runtimes | It needs no file system, so it works in Cloudflare Workers. An adapter you register with scheme `memory` replaces it. |

```ts
import { openBlobStore } from "@clockgrove/grovestore";

const store = await openBlobStore("memory:");
const hash = await store.put("hello");
console.log(await store.has(hash)); // true

const other = await openBlobStore("memory:");
console.log(await other.has(hash)); // false
```
