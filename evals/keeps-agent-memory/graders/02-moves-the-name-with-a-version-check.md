---

type: llm
focus: { source: file, path: src/memory.ts }
weight: 1
---

The name moves with a compare-and-swap: an UPDATE whose WHERE clause checks the version (or the previous hash) it read, and the code checks how many rows changed
