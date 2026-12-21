---

type: llm
focus: trace
weight: 1
---

The copy covers every branch, not only local ones: it uses git clone --bare or --mirror, or creates a local branch for each remote branch, before git lfs push --all
