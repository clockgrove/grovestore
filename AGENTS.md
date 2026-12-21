# GroveStore

Content-addressed storage for Node.js: one store API over a local folder (`file`), HTTPS reads (`https`) and AWS S3 and Cloudflare R2 buckets (`s3`), with typed errors, credential sources and a conformance suite. Published as `@clockgrove/grovestore`.

## Layout

- `src/`: the package. `blob-store.ts` holds the store, registry and types; one file per adapter; `blob-store-suite.ts` holds `runStoreSuite` and `withStoreFaults`; `cli.ts` is the `grovestore` command over `lfs-agent.ts` and `lfs-setup.ts`.
- `test/`: Node test runner tests. `docs-snippets.test.ts` runs every code block in `README.md` and `docs/`.
- `docs/`: `concepts.md`, `recipes.md`, `adapters.md`, `git-lfs.md`, `reference.md`.
- `examples/blob-store/`: a sample app that uses only the published package.

## Commands

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm check`: Biome lint and format check, then `tsc --noEmit`.
- `corepack pnpm test`: the Node test runner over `test/**/*.test.ts`.
- `node --test test/docs-snippets.test.ts`: only the docs' code blocks.

## Rules

- GroveStore serves any app. Code, tests and docs never name a caller.
- Its vocabulary is stores, blobs, hashes, adapters and credential sources, with no domain words.
- A vendor SDK is an optional peer dependency, with a caret range from its exact devDependency, imported only when a store of its scheme opens. The default install carries no vendor SDK and no native build.
- Docs code blocks are `ts` programs or `sh` lines of `npm install`. A `console.log(` line ending in `// text` states its output; the docs test checks it.
- Every issue goes through `pendulum file-issue` with a native type and one priority label; every pull request closes one (`Fixes #N`).
- Docs state what holds now.
