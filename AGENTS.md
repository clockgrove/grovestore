# GroveStore

Content-addressed media storage for any app: one store API over folders, HTTPS, buckets and Git, with typed errors, credential sources and a conformance suite. Published as `@clockgrove/grovestore`.

## Commands

- `corepack pnpm install --frozen-lockfile`
- `corepack pnpm check`: Biome lint and format check, then `tsc --noEmit`.
- `corepack pnpm test`: the Node test runner over `test/**/*.test.ts`.

## Rules

- GroveStore serves any app. Code, tests and docs never name a caller.
- Its vocabulary is stores, blobs, hashes, adapters and credential sources, with no domain words.
- A vendor SDK is an optional peer dependency, pinned exactly, imported only when a store of its scheme opens. The default install carries no vendor SDK and no native build.
- Every issue goes through `pendulum file-issue` with a native type and one priority label; every pull request closes one (`Fixes #N`).
- Docs state what holds now.
