---

tags: [skills]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

I'm building a Node 26 TypeScript agent runtime. Several agents run at once and each can update a named memory (like 'notes/project'). Add src/memory.ts using @clockgrove/grovestore for the content and SQLite for the index: readMemory(name) returns the latest text, and updateMemory(name, change) where change(oldText) returns the new text. Two agents updating the same name at the same moment must not lose either update. Locally store under ./memory. Don't add packages I don't need.
