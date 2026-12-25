# Contributing to GroveStore

Issues and pull requests are welcome, and so are private security reports ([SECURITY.md](SECURITY.md)). Open an issue before a large change, so we can agree on it first.

Follow semantic versioning. Only a major release may break the public API. Keep minor and patch releases backward compatible.

GroveStore is licensed under the [MIT License](LICENSE). Contributions are accepted under the MIT License: by opening a pull request you agree that your contribution is licensed under it, and you confirm that you have the right to license it so.

Read [AGENTS.md](AGENTS.md) for the repository rules; they apply to human and agent contributors alike.

## Issues

Search the existing issues first. Each issue has a native type (`Feature`, `Task` or `Bug`) and exactly one priority label: `P0`, `P1` or `P2`.

## Build and test

Node 24 or later and Corepack, which fetches the pnpm version `package.json` pins:

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm check
corepack pnpm test
```

`check` runs Biome and the type checker. `test` runs the unit tests, and so does every pull request. The integration tests (`test/*.integration.test.ts`) start other programs or servers, reach real services or wait on real time. `corepack pnpm test:integration` runs them, and `corepack pnpm test:all` runs both sets. Both sets run on Linux daily (`.github/workflows/full-suite.yml`) and before each release.

A change to `README.md`, `docs/` or `skills/` also needs `node --test test/docs-snippets.integration.test.ts`, which runs each code block in `README.md` and `docs/` and checks its output against the `// ...` comments on its `console.log` lines.

The release suite (`.github/workflows/release-suite.yml`) runs `check` and every test on Linux, macOS and Windows before each release, weekly and by hand. On Linux it also runs the live tests below.

### Live tests

Four test files run against a real service. Each skips every test, and names the missing variables, when any of its variables is absent. Each run writes only under its own `grovestore-ci/<run>` prefix and deletes everything there when it ends, pass or fail. The AWS test also aborts unfinished multipart uploads.

| File                                        | Service                           | Variables                                                                            | Smallest permissions                                                                                                                                                                                                                                                               |
| ------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/blob-store-r2.integration.test.ts`    | Cloudflare R2 through `s3`        | `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`             | An R2 API token with Object Read & Write scoped to that bucket.                                                                                                                                                                                                                    |
| `test/blob-store-aws.integration.test.ts`   | AWS S3 through `s3`               | `AWS_S3_BUCKET`, `AWS_S3_REGION`, `AWS_S3_ACCESS_KEY_ID`, `AWS_S3_SECRET_ACCESS_KEY` | An IAM user's access key whose policy allows, on that bucket only, `s3:ListBucket` and `s3:ListBucketMultipartUploads` on `arn:aws:s3:::<bucket>`, and `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on `arn:aws:s3:::<bucket>/grovestore-ci/*`. |
| `test/blob-store-azure.integration.test.ts` | Azure Blob through `az`           | `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_CONTAINER`, `AZURE_STORAGE_KEY`              | The account's base64 access key.                                                                                                                                                                                                                                                   |
| `test/blob-store-gcs.integration.test.ts`   | Google Cloud Storage through `gs` | `GCS_BUCKET`, `GCS_SERVICE_ACCOUNT_KEY`                                              | A service account with `storage.objects.create`, `storage.objects.get`, `storage.objects.list` and `storage.objects.delete` on that bucket only, through a custom role or `roles/storage.objectUser` granted on the bucket.                                                        |

The `AWS_S3_` prefix keeps ambient `AWS_*` credentials from turning the AWS test on. The Azure test signs share links, which a SAS cannot do, so it needs an account key. An account key controls the whole storage account, so use a storage account that holds only the test container. `GCS_SERVICE_ACCOUNT_KEY` holds the contents of the service account's JSON key file. The test signs share links locally with that key, so the account needs no IAM signing permission.

To run one, set its variables, then run its file:

```sh
node --test test/blob-store-r2.integration.test.ts
node --test test/blob-store-aws.integration.test.ts
node --test test/blob-store-azure.integration.test.ts
node --test test/blob-store-gcs.integration.test.ts
```

The release suite passes each variable as a repository secret of the same name on Linux. It fails when an R2 secret is missing. It warns and skips when an AWS, Azure or Google Cloud secret is missing.

The core, `file` and `s3` suites also run on Deno and Bun. Each command needs `deno` or `bun` on `PATH` and runs after the install above.

```sh
corepack pnpm test:deno
corepack pnpm test:bun
```

## Pull requests

- Reference the issue the pull request resolves, for example `Fixes #123`, and keep it to that one outcome.
- Report the commands you ran and their results.
- Update `README.md` and `docs/` in the same pull request when behavior changes.
- Never include credentials, secrets, personal data or private source in an issue, a pull request or a commit.

## Security

Report a suspected vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue or pull request.
