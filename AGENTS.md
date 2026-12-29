# GroveStore

Content-addressed storage for Node.js: one store API over a local folder (`file`), HTTPS reads (`https`) and AWS S3 and Cloudflare R2 buckets (`s3`), with typed errors, credential sources and a conformance suite. Published as `@clockgrove/grovestore`.

## Layout

- `src/`: the package. `index.ts` and `core.ts` list the subjects in `exports/`, and each file there names its subject's exports. `blob-store.ts` holds the store, registry and types; `blob-store-files.ts` holds `openFiles`, named files over a backend's records; one file per adapter; `blob-store-suite.ts` holds `runStoreSuite` and `withStoreFaults`; `agent-tools.ts` is the SDK-neutral tool core and each `agent-tools-*.ts` is one agent SDK entry point (`ai-sdk`, `openai-agents`, `claude-agent-sdk`); `cli.ts` is the `grovestore` command: the file commands in `cli-files.ts`, `grovestore mcp` in `cli-mcp.ts`, the Git LFS commands over `lfs-agent.ts` and `lfs-setup.ts`.
- `test/`: Node test runner tests. A test file that starts another program or a real server, reaches a real service or waits on real time is an integration test, named `*.integration.test.ts`; every other file is a unit test. `docs-snippets.integration.test.ts` runs every code block in `README.md`, `docs/` and `skills/`.
- `docs/`: `concepts.md`, `recipes.md`, `adapters.md` and `reference.md` each list the pages of the folder beside them, one page per subject. `erasure.md`, `app-database.md`, `git-lfs.md` and `command-line.md` stand alone.
- `skills/`: agent skills for apps that use the package, one folder each; `.claude-plugin/` makes the repository a Claude Code plugin that carries them. `evals/` holds the tasks that test them: `TMPDIR=<a folder outside /tmp> claude plugin eval . --scaffold --allow-tools Write Edit Bash`, from a clone with no `node_modules`, or `TMPDIR=<a folder outside /tmp> claude plugin eval . --tag triggers --ablation none` for just the trigger cases. Run evals by hand before a release that changes a skill, never in CI. Under `/tmp` the eval sandbox lets no shell command write. A judge sees only the first and last 12 messages of a run, so a check on written code reads the file with `focus: { source: file, path: ... }`.
- `examples/blob-store/`: a sample app that uses only the published package.

## Commands

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm check`: Biome lint and format check, then `tsc --noEmit`.
- `corepack pnpm test`: the unit tests, which every pull request runs. `corepack pnpm test test/<name>.test.ts` runs only that file, and `--test-name-pattern=<name>` only the tests of that name.
- `corepack pnpm test:integration`: the integration tests. They run daily and before each release, not for each change. `corepack pnpm test:all` runs both sets.
- `corepack pnpm test:deno`: `deno test` over the core, `file` and `s3` tests. Needs `deno` on `PATH`.
- `corepack pnpm test:bun`: `bun test` over the same tests. Needs `bun` on `PATH`.
- `node --test test/docs-snippets.integration.test.ts`: only the docs' code blocks. Run it when a change touches `README.md`, `docs/` or `skills/`.

## Rules

- GroveStore serves any app. Code, tests and docs never name a caller.
- Its vocabulary is stores, blobs, hashes, adapters and credential sources, with no domain words.
- A vendor SDK is an optional peer dependency, with a caret range from its exact devDependency, imported only when a store of its scheme opens. The default install carries no vendor SDK and no native build.
- Docs code blocks are `ts` programs or `sh` lines of `npm install`. A `console.log(` line ending in `// text` states its output; the docs test checks it.
- Every issue goes through `pendulum file-issue` with a native type, one priority label and `--labels pendulum:objective,pendulum:draft`; only a very small fix goes without those two. Whoever files one starts it with `pendulum start` in the same turn, or says in its first line what it waits for. Objectives run in the local loop, `pendulum serve`. Every pull request closes an issue (`Fixes #N`).
- Docs state what holds now. A change to the API, the `grovestore` command or an SDK range updates the skills in the same pull request.
- A feature goes in its subject's own files: `src/exports/`, a page under `docs/reference/`, `docs/concepts/` or `docs/recipes/`, and a file under `skills/grovestore/references/`. A new subject is a new file and one line in the sorted list beside it. `README.md` and `SKILL.md` change only when what every reader needs changes.
- Markdown tables are not padded into columns: padding makes one wider cell rewrite every row.
- A change adds no entry to a file that unrelated changes also add to when the item can carry it itself. A list that must exist is sorted and checked against what it lists.
