---

type: llm
focus: { source: file, path: src/files.ts }
weight: 1
---

deleteFile checks isStillUsed before removing, and checks that store.remove exists instead of asserting it
