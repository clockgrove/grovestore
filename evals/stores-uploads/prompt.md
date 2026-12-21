---

tags: [skills]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

I'm building a small Node 26 TypeScript service. Add src/files.ts using @clockgrove/grovestore. It needs saveUpload(req, fileName) which takes a Node http IncomingMessage of unknown length and content (can be several GB) and returns a record I can put in my db, sendFile(record, res) which streams it back to an http ServerResponse, and deleteFile(record, isStillUsed) where isStillUsed(hash) is my async db lookup. Locally it should write to ./uploads, in production to our Cloudflare R2 bucket using env vars. Write the file and a package.json with the right dependencies.
