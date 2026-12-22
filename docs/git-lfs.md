# Git LFS

A Git repository can keep its Git LFS media in any GroveStore store instead of the Git host's LFS storage. Git LFS names an object by its SHA-256, and so does GroveStore, so pointer files, `.gitattributes` and your workflow stay the same.

- [Set up a clone](#set-up-a-clone)
- [Commands](#commands)
- [Credentials](#credentials)
- [Use it in CI](#use-it-in-ci)
- [What you give up](#what-you-give-up)
- [When something fails](#when-something-fails)

## Set up a clone

You need Git, Git LFS (run `git lfs install` once per machine) and Node 24 or later. Install `@clockgrove/grovestore` with npm's `--global` option, so the command is there before a repository is checked out.

A cloud store also needs its SDK packages, installed the same way. The [adapters page](adapters.md) lists them, and `setup` names the missing ones.

In a repository you already have, run `grovestore lfs setup <store-uri>`. Then `git push` sends each new LFS object to the store.

To move media that is already on the host, use a bare clone. `git lfs push --all` sends the media of local branches and tags only, and in a bare clone every branch is local. (A `--mirror` clone also brings pull request refs, whose media `push` then leaves out.)

1. `git clone --bare <repository-url>` and `cd` into it
2. `git lfs fetch --all`
3. `grovestore lfs setup <store-uri>`
4. `git lfs push --all origin`

To check the copy, make a second bare clone, run setup in it before anything else, then `git lfs fetch --all`. It fails if the store lacks an object. Media that only a deleted branch or a fork's pull request uses is not copied.

Every new clone needs setup too, because Git never copies these settings from a remote. Set up before the first checkout, so that no download goes to the host:

1. `git clone --no-checkout <repository-url>`
2. `cd` into the clone and run `grovestore lfs setup <store-uri>`
3. `git checkout main`, or the branch you want

In a clone that holds pointer files already, run setup and then `git lfs pull`.

A store URI has the same form as everywhere else ([Stores](../README.md#stores)), such as `file:///srv/media` (`file:///C:/media` on Windows) or `s3://my-bucket/media?region=us-east-1`. Quote a URI that holds `?` or `&` in your shell. Objects are at `<base>/sha256/<hash>`, so a store the library writes and one Git LFS writes are the same thing.

## Commands

| Command                            | What it does                                                                                 |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| `grovestore lfs setup <store-uri>` | Points this clone's Git LFS at the store. Run it again to change the store.                  |
| `grovestore lfs repair`            | Rewrites the three settings for the Node and command that run it, and keeps the saved store. |
| `grovestore lfs remove`            | Removes the settings `setup` wrote. Git LFS uses the host again.                             |
| `grovestore lfs agent <store-uri>` | The Git LFS custom transfer agent. Git LFS starts it; you do not run it by yourself.         |

`setup` writes three settings to the clone's local Git config and prints each one:

- `lfs.standalonetransferagent`: Git LFS sends every transfer to the agent and does not ask the host.
- `lfs.customtransfer.grovestore.path`: the Node program that ran `setup`.
- `lfs.customtransfer.grovestore.args`: the command's own path, `lfs agent` and the store URI.

It writes nothing else, and it fails if the clone already names another standalone transfer agent.

A version manager keeps each Node version in its own folder. When Node or `grovestore` sits inside the folder of one version of nvm (nvm-windows too, including its `NVM_SYMLINK` folder), fnm or Volta, `setup` and `repair` print a note on stderr: removing that version stops Git LFS in this clone. Setup cannot write a path that outlives the version, because with nvm the global package is removed with it. Install `@clockgrove/grovestore` with the Node you keep and run `grovestore lfs repair` in the clone. `repair` takes no arguments. It fails if the clone has no GroveStore settings (run `setup` with the store URI then) or if the saved command line is not one that `setup` wrote.

## Credentials

The agent reads credentials from its environment each time Git LFS starts it. None is written to Git config or printed. `setup` refuses a URI with a username, password or token in it.

| Store           | Looks for, in order                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `s3`            | `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (with `AWS_SESSION_TOKEN` if set), then the profile in `AWS_PROFILE`, then the platform identity |
| `az`            | `AZURE_STORAGE_KEY`, then `AZURE_STORAGE_SAS_TOKEN`, then the platform identity                                                                  |
| `gs`            | the platform identity, which includes a key file named by `GOOGLE_APPLICATION_CREDENTIALS`                                                       |
| `vercel-blob`   | `BLOB_READ_WRITE_TOKEN`, then the platform identity (Vercel OIDC)                                                                                |
| `file`, `https` | nothing                                                                                                                                          |

For Cloudflare R2, put the R2 access key in the two `AWS_` variables, and unset an `AWS_SESSION_TOKEN` left from another account. A profile and a platform identity each need one more SDK package: see [Profiles and platform identities](concepts.md#profiles-and-platform-identities).

## Use it in CI

Give the job a key that can only read. In GitHub Actions:

1. Check out with `actions/checkout` and leave its `lfs` option off, so it fetches pointers only.
2. Set up Node 26 and install the package and the store's SDK globally.
3. Run `grovestore lfs setup <store-uri>`, then `git lfs pull`, with the credential variables set from secrets on that step.

With a store that takes no writes, such as an `https` one, `git lfs pull` works and a `git push` of new media fails with the store's error.

## What you give up

- **Web previews.** The host shows pointer text instead of images and other media, and its source archives hold pointers.
- **Forks and outside contributors.** Access to the repository no longer gives access to the media. Each person needs credentials for the store, and a job run for a fork's pull request usually gets no secrets. A public `https` address for the same objects lets anyone pull.
- **Setup by default.** Each clone runs `setup` once. Without it, Git LFS asks the host, which does not have the objects.
- **The host's checks.** The host cannot tell whether an object reached the store. Some hosts refuse a push whose pointers name LFS objects they do not hold; GitHub reports this as `GH008`. Try a push to a test repository on your host before you move a team.

File locks are separate: `git lfs lock` still talks to the host.

## When something fails

Git LFS prints the store's [error kind](reference.md#storeerror) and message beside the object's hash.

| Kind              | What it means here                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `not_found`       | The store has no such object. Whoever committed the file has not pushed it to this store.   |
| `forbidden`       | The credential may not read or write the object. This is never reported as a missing one.   |
| `unauthenticated` | The store got no usable credential. Check the variables above.                              |
| `hash_mismatch`   | The stored bytes are not the ones committed. The pull fails and the pointer stays in place. |
| `unsupported`     | The store takes no writes, or an SDK package is missing; the message says which.            |

If Git LFS cannot start the agent, the Node or the command that `setup` saved is gone, as after a removed Node version or a moved install. Windows is the same. Install `@clockgrove/grovestore` globally under the Node you use now, with the store's SDK, then run `grovestore lfs repair` in each affected clone. `GIT_TRACE=1 git lfs pull` shows the saved command line.

Transfers stream, so a large file does not need memory of its size, and Git LFS shows its usual progress.
