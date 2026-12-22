# Contributing to GroveStore

Issues and pull requests are welcome, and so are private security reports ([SECURITY.md](SECURITY.md)). Open an issue before a large change, so we can agree on it first.

Follow semantic versioning. Only a major release may break the public API. Keep minor and patch releases backward compatible.

GroveStore is licensed under the [MIT License](LICENSE). Contributions are accepted under the MIT License: by opening a pull request you agree that your contribution is licensed under it, and you confirm that you have the right to license it so.

Read [AGENTS.md](AGENTS.md) for the repository rules; they apply to human and agent contributors alike.

## Issues

Search the existing issues first. Each issue has a native type (`Feature`, `Task` or `Bug`) and exactly one priority label: `P0`, `P1` or `P2`.

## Build and test

Node 26 or later and Corepack, which fetches the pnpm version `package.json` pins:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm check
corepack pnpm test
```

`check` runs Biome and the type checker. `test` runs every test, including the one that runs each code block in `README.md` and `docs/` and checks its output against the `// ...` comments on its `console.log` lines.

The core, `file` and `s3` suites also run on Deno and Bun. Each command needs `deno` or `bun` on `PATH` and runs after the install above. CI runs both in a `runtimes` job beside `ci`.

```sh
corepack pnpm test:deno
corepack pnpm test:bun
```

The release suite (`.github/workflows/release-suite.yml`) runs the same commands on Linux, macOS and Windows before each release, weekly and by hand. On Linux it also runs `test/blob-store-r2.test.ts` against a live Cloudflare R2 bucket named by `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`; it writes only under its own `grovestore-ci/<run>` prefix and deletes everything there when it ends, pass or fail. Without those variables the file skips.

## Pull requests

- Reference the issue the pull request resolves, for example `Fixes #123`, and keep it to that one outcome.
- Report the commands you ran and their results.
- Update `README.md` and `docs/` in the same pull request when behavior changes.
- Never include credentials, secrets, personal data or private source in an issue, a pull request or a commit.

## Security

Report a suspected vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue or pull request.
