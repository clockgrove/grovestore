---

tags: [skills]
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash]
---

our github repo has ~40GB of LFS files and the bandwidth bill is silly. we want the media in our Cloudflare R2 bucket (bucket game-media, account id abc123) using grovestore. write MIGRATION.md with the exact steps for whoever does the move and for everyone else on the team, plus .github/workflows/build.yml which checks out the repo and gets the media. dont run anything, just write the two files
