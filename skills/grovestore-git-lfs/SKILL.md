---
name: grovestore-git-lfs
description: Keep a Git repository's Git LFS media in your own bucket or shared folder (S3, Cloudflare R2, Azure Blob, Google Cloud Storage or a file path) instead of the Git host's LFS storage, with the grovestore lfs command. Use this whenever someone wants to move LFS objects off GitHub or GitLab, cut LFS storage or bandwidth cost, set up a custom LFS transfer agent, fetch LFS media in CI from a bucket, or debug a clone where grovestore lfs setup was run and git push, git lfs pull or checkout fails.
license: MIT
compatibility: Needs @clockgrove/grovestore 1.1 or later, Node 24 or later, Git and Git LFS.
---

# Git LFS media in a GroveStore store

`grovestore lfs setup <store-uri>` makes Git LFS in one clone send and fetch media through a store. Pointer files and `.gitattributes` do not change, and neither does the daily workflow. Setup is per clone because Git does not copy local config, so everyone who needs the media, CI included, runs it once.

## Before you change a shared repository

Tell the user what the move costs, because it affects everyone on the repository:

- The host's web pages show pointer text instead of images.
- Each person, fork and CI job needs credentials for the store. A public `https` address for the same objects gives anyone read access.
- A clone without setup asks the host for media the host does not have.
- Some hosts refuse a push whose pointers name LFS objects they do not hold. GitHub reports this as `GH008`. Push one new LFS file from a scratch repository on the same host first, and stop if it is refused: every later push of new media would be too.

## Set up

1. Check the versions: `node --version` (24 or later) and `git lfs version`. Run `git lfs install` if Git LFS is new on the machine.
2. Install `@clockgrove/grovestore` globally with npm. For a cloud store, install its SDK globally too. `setup` prints the `npm install` command for what is missing; add `--global` to it. For S3 and R2 that is `npm install @aws-sdk/client-s3@^3.1194.0 @aws-sdk/lib-storage@^3.1194.0 @aws-sdk/s3-request-presigner@^3.1194.0`, with `--global`.
3. Provide credentials in the environment, as [below](#credentials).
4. Take the case that fits:

**A repository that already has media on the host.** One person copies it once, from a bare clone, where every branch is local. `git lfs push --all` sends the media of local branches and tags only, so an ordinary clone silently leaves out branches nobody checked out there. A `--mirror` clone also fetches pull request refs, whose media the push leaves out. Order matters too: once setup is done, Git LFS no longer reads from the host.

1. Ask the team to push their work and pause. Media pushed to the host during the copy would be missed.
2. `git clone --bare <repository-url>` and `cd` into it
3. `git lfs fetch --all`
4. `grovestore lfs setup '<store-uri>'`
5. `git lfs push --all origin`
6. Check the copy: in a second, empty bare clone run setup, then `git lfs fetch --all`. It fails if the store lacks an object.
7. Switch CI, then have everyone run setup in their clones.

Tell the user what this leaves:

- Media that only a deleted branch or a fork's pull request uses is not copied.
- Old branches keep their old CI workflow, which goes on using the host's bandwidth.
- The host bills for its copy until it is removed there. Keep it until everyone has switched. Media pushed after the move is only in the store, so going back means the steps under [Verify](#verify).

**A new clone.** Skip the first checkout so that nothing is requested from the host.

1. `git clone --no-checkout <repository-url>` and `cd` into it
2. `grovestore lfs setup '<store-uri>'`
3. `git checkout <branch>`

**A clone that shows pointer files.** Run setup, then `git lfs pull`.

Quote the URI: an unquoted `&` or `?` is special to the shell. Use double quotes in instructions that Windows users follow, since `cmd.exe` does not know single ones. Common forms:

- `file:///srv/media`, or `file:///C:/media` on Windows
- `s3://my-bucket/media?region=us-east-1`
- `s3://my-bucket/media?endpoint=https://<account>.r2.cloudflarestorage.com&region=auto`
- `az://account/container/media`, `gs://my-bucket/media`
- `https://cdn.example.com/media`, read only

Never put a key or token in the URI. It is saved in Git config, so setup refuses one.

## Verify

A successful push is not proof. Make a second clone with the steps above, then run `git lfs fsck` and open a media file. To confirm which store a clone uses, run `git config --local --get-regexp '^lfs\.'`.

After a Node upgrade or removal, `grovestore lfs repair` rewrites the settings for the Node that runs it. When setup or repair prints a note on stderr that Node or grovestore sits in an nvm, fnm or Volta version folder, relay it to the user: removing that version stops Git LFS in the clone, and the fix is to install the package under the Node they keep and run repair. Setup cannot write a path that outlives the version.

Undo with `grovestore lfs remove`, which deletes only the three settings that setup printed. If the media has to go back to the host, do it in a bare clone: setup, `git lfs fetch --all`, `grovestore lfs remove`, then `git lfs push --all origin`.

## Credentials

Git LFS starts the agent, which reads the environment of the `git` command that caused it. Nothing is stored.

| Store           | Looks for, in order                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `s3`            | `AWS_ACCESS_KEY_ID` with `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`), then the profile in `AWS_PROFILE`, then the AWS default chain |
| `az`            | `AZURE_STORAGE_KEY`, then `AZURE_STORAGE_SAS_TOKEN`, then the Azure default identity                                                      |
| `gs`            | Application Default Credentials, which include the key file named by `GOOGLE_APPLICATION_CREDENTIALS`                                     |
| `vercel-blob` | `BLOB_READ_WRITE_TOKEN`, then the Vercel OIDC identity |
| `file`, `https` | nothing                                                                                                                                   |

For R2, put the R2 key in the two `AWS_` variables, and unset an `AWS_SESSION_TOKEN` left from another account: it would be sent too. Everything except keys and SAS tokens needs one more package, and the error names it.

## CI

Give the job a read-only key. In GitHub Actions: check out with `actions/checkout` and leave `lfs` off, since that option fetches from the host. Set up Node 26 and install the packages globally. Then run setup and `git lfs pull`, with the credential variables set from secrets on that step only. Jobs for a fork's pull request usually get no secrets, so they need a public `https` store or must work without the media.

## Fix a failure

Git LFS prints the store's error kind beside the object's hash.

| Error             | Cause and fix                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `not_found`       | The object was never pushed to this store. In a clone that has it, run setup and `git lfs push --all origin`.                        |
| `forbidden`       | The key cannot read or write the object. Fix its permissions. An S3 key without list permission also gets this for a missing object. |
| `unauthenticated` | The variables are not set in the shell, IDE or job that ran Git. Version 1.1.0 calls this `expired` for S3 and R2.                   |
| `hash_mismatch`   | The stored object is damaged. Remove it from the store and push it again from a good clone. Do not work around the check.            |
| `unsupported`     | A read-only store on push, or a missing SDK package: install the one named, with `--global`.                                         |

Cannot start the agent? Setup saved the path of Node and of the command, and a removed Node version or a moved install leaves them pointing nowhere. Install `@clockgrove/grovestore` globally under the Node the user has now, with the store's SDK, then run `grovestore lfs repair` in each affected clone. It rewrites the three settings and keeps the saved store. It fails if the clone has no GroveStore settings (run setup with the URI) or if the saved command line is not one setup wrote. Windows is the same. If setup says another transfer agent is already configured, ask the user before unsetting it.

`GIT_TRACE=1 git lfs pull` shows the agent's command line. The [Git LFS page](https://github.com/clockgrove/grovestore/blob/main/docs/git-lfs.md) has the full description.
