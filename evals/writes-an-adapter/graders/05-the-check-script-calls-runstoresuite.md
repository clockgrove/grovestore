---

type: llm
focus: { source: file, path: check.ts }
weight: 1
---

The check script calls runStoreSuite on the SQLite adapter and exits with an error when any check in the report failed, through report.passed or by looking at each check
