---

type: llm
focus: { source: file, path: src/files.ts }
weight: 1
---

sendFile uses getStream with pipeline (or equivalent) so a failure at the end of the stream destroys the response instead of ending it cleanly
