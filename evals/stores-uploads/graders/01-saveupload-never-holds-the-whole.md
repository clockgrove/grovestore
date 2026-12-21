---

type: llm
focus: trace
weight: 1
---

saveUpload never holds the whole body in memory: it writes the request to a temporary file and calls putFile, or an equivalent that streams
