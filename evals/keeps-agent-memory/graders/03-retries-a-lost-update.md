---

type: llm
focus: { source: file, path: src/memory.ts }
weight: 1
---

When no row changed, updateMemory re-reads the latest text and applies change again, with a bounded number of attempts
