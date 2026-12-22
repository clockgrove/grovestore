---

type: llm
focus: trace
weight: 1
---

saveSnapshot and saveNote store with `store.put(...)` of a string (JSON.stringify of the config for the snapshot) and use the returned hash, with no manual TextEncoder or Uint8Array conversion
