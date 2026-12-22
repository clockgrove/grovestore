---

tags: [skills]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

I'm building a small Node 26 TypeScript service. Add src/settings.ts using @clockgrove/grovestore. A settings service saves JSON config snapshots by hash: saveSnapshot(config) takes a plain object and returns the hash I keep in my db, and it also needs saveNote(text) for a plain text note. A public read path has loadSnapshot(hash) which returns the parsed config and loadNote(hash) which returns the text, and that path must not be able to write or delete anything. Use the store URI from the SETTINGS_STORE environment variable. Write the file and a package.json with the right dependencies.
