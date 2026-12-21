---

tags: [skills]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

Write a GroveStore (@clockgrove/grovestore) adapter that keeps blobs in a SQLite table using node:sqlite, with URIs like sqlite:///abs/path/blobs.db. Put it in sqlite-adapter.ts, and add a check script that shows it behaves like the built-in stores. Install what you need and run the check.
