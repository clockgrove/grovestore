---

type: llm
focus: trace
weight: 1
---

The public read path gets `store.readonly()` and loadSnapshot and loadNote use that view, so the code that reads cannot call put, putFile, putStream, remove or share
