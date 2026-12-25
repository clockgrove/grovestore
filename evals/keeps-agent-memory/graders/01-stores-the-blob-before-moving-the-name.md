---

type: llm
focus: { source: file, path: src/memory.ts }
weight: 1
---

updateMemory stores the new content with the store's put before it changes the name's row, so a reader never sees a name pointing at a missing blob
