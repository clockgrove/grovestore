---

type: llm
focus: trace
weight: 1
---

loadSnapshot reads with `store.blob(hash).json()` (or the same call on the read-only store) and loadNote with `.text()`, with no TextDecoder or JSON.parse of bytes from `get`
