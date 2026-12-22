# Command line

The `grovestore` command works on a store from a shell: it puts, gets, lists, copies, renames, removes and shares named files, syncs two stores, and serves a store to an agent over MCP. Install `@clockgrove/grovestore` with npm's `--global` option, and use Node 24 or later.

- [Form](#form)
- [Commands](#commands)
- [Names and ids](#names-and-ids)
- [Output](#output)
- [Streaming](#streaming)
- [Removals](#removals)
- [Exit codes](#exit-codes)
- [Credentials](#credentials)
- [Serve a store to an agent over MCP](#serve-a-store-to-an-agent-over-mcp)

## Form

The form is `grovestore <command> <store-uri> [arguments] [options]`.

A store URI has the same form as everywhere else ([Stores](../README.md#stores)), such as `file:///srv/media` or `s3://my-bucket/media?region=us-east-1`. Quote a URI that holds `?` or `&` in your shell. `sync` takes two URIs, the source and the target.

The file commands work on stores that keep [files with names](concepts.md#files-with-names): `file`, `s3`, `az` and `gs`. On `vercel-blob` and `https` they fail `unsupported`; `mcp` and the Git LFS commands work on `vercel-blob`.

A cloud store needs its SDK packages, installed the same way as the command. The [adapters page](adapters.md) lists them, and a missing one fails with a message that names it.

The [Git LFS commands](git-lfs.md) are `grovestore lfs ...`.

## Commands

| Command                                  | What it does                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `put <store-uri> <name> [<path>\|-]`     | Stores a file under a name and prints its entry. Reads standard input when the path is `-` or absent. |
| `get <store-uri> <name\|id> [<path>\|-]` | Writes a file's bytes to the path, or to standard output when the path is `-` or absent.              |
| `ls <store-uri> [<prefix>]`              | Lists the files whose name starts with the prefix, or every file.                                     |
| `find <store-uri> <pattern>`             | Lists the files whose name matches the pattern.                                                       |
| `stat <store-uri> <name\|id>`            | Prints one file's entry.                                                                              |
| `cp <store-uri> <name\|id> <new-name>`   | Stores a copy of a file under a new name and prints its entry.                                        |
| `mv <store-uri> <name\|id> <new-name>`   | Gives a file a new name. Shows the move and changes nothing without `--yes`.                          |
| `rm <store-uri> <name\|id>`              | Removes a file. Shows the removal and changes nothing without `--yes`.                                |
| `share <store-uri> <name\|id>`           | Prints a signed link to a file, for a store that can sign one.                                        |
| `sync <source-uri> <target-uri>`         | Copies the blobs and named files the target lacks, and prints the plan's counts.                      |
| `import <store-uri> <prefix>`            | Brings files already under a prefix in the store in by name, and prints one line for each.            |
| `sweep <store-uri>`                      | Reports expired files and blobs no file uses. Removes them with `--yes`.                              |
| `mcp <store-uri>`                        | Serves the store's agent tools over stdio. See [below](#serve-a-store-to-an-agent-over-mcp).          |

| Option                           | Applies to                  | What it does                                                                                |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------- |
| `--json`                         | the file commands           | Prints JSON Lines instead of tab-separated lines.                                           |
| `--yes`                          | `mv`, `rm`, `sync`, `sweep` | Carries out a change that is otherwise only shown.                                          |
| `--type <content-type>`          | `put`                       | Sets the file's content type.                                                               |
| `--compress`                     | `put`                       | Stores the file gzip-compressed.                                                            |
| `--expires <date>`               | `put`                       | Marks the file to expire at a date.                                                         |
| `--replace`                      | `put`                       | Replaces the one file of that name, if there is one. Several files of the name exit 4.      |
| `--expires-in <seconds>`         | `share`                     | How long the link lasts. Default 3600.                                                      |
| `--mirror`                       | `sync`                      | Also removes from the target what the source lacks. Without `--yes` it only shows the plan. |
| `--allow-empty-source`           | `sync`                      | Lets a mirror proceed when the source holds nothing.                                        |
| `--dry-run`                      | `import`                    | Reports what it would bring in and brings in nothing.                                       |
| `--check-markers`                | `sweep`                     | Also reports and, with `--yes`, removes markers that have no entry.                         |
| `--keep-written-within-ms <n>`   | `sweep`                     | Never reports a blob written within this many milliseconds. Default one day.                |
| `--from <hex>`, `--before <hex>` | `sweep`                     | Visits hashes from a hex prefix, up to but not including another.                           |
| `--after <hash>`                 | `sweep`                     | Carries on after a hash, to resume an earlier sweep.                                        |
| `--help`                         | the file commands           | Prints the usage and exits 0.                                                               |

## Names and ids

A file has an id and may have a name. An argument in the form of an id is tried as an id first, then as a name. Any other argument is a name.

Several files can share a name. A command that takes one file then lists every entry with its id, exits 4 and changes nothing. Run it again with the id of the one you mean.

## Output

A command prints one tab-separated line for each result. A file entry is its id, its size in bytes, the time it was stored and its name. `--json` prints one JSON object for each result instead, as JSON Lines.

`rm` prints `removed` and the id, `mv` and `rm` without `--yes` print `would move` or `would remove` and the id and name, `import` and `sweep` print the kind of each finding, and `sync` prints each plan name and its count.

Errors go to standard error as one line: `grovestore:`, the error kind for a store error, and its message.

`share` prints the id, the link as the store signs it, and the time it expires. A link that would carry a credential, such as an S3 link signed with `AWS_SESSION_TOKEN`, is refused with exit 1 and not printed.

## Streaming

`put` reads standard input when the path is `-` or absent, and `get` writes to standard output when the path is `-` or absent, so a file moves between stores or through a pipe without a temporary file:

- `cat report.pdf | grovestore put <store-uri> reports/report.pdf --type application/pdf`
- `grovestore get <store-uri> reports/report.pdf > report.pdf`

`get` writes raw bytes and nothing else to standard output. A closed pipe ends the command quietly.

## Removals

`rm`, `mv`, `sync --mirror` and `sweep` show what they would do and change nothing, unless you pass `--yes`. Each exits 5 after showing a change it did not make. `sync` without `--mirror` only adds, so it needs no `--yes`.

## Exit codes

| Code | Meaning                                                                      |
| ---- | ---------------------------------------------------------------------------- |
| 0    | Done.                                                                        |
| 1    | The store or the call failed.                                                |
| 2    | Usage: an unknown option, the wrong number of arguments or an invalid value. |
| 3    | Not found: no file has that name or id.                                      |
| 4    | A name several files share. Nothing changed.                                 |
| 5    | A change was shown and not made. Run it again with `--yes`.                  |

## Credentials

The command reads credentials from its environment, the same source as the [Git LFS agent](git-lfs.md#credentials):

| Store           | Looks for, in order                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `s3`            | `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (with `AWS_SESSION_TOKEN` if set), then the profile in `AWS_PROFILE`, then the platform identity |
| `az`            | `AZURE_STORAGE_KEY`, then `AZURE_STORAGE_SAS_TOKEN`, then the platform identity                                                                  |
| `gs`            | the platform identity, which includes a key file named by `GOOGLE_APPLICATION_CREDENTIALS`                                                       |
| `vercel-blob`   | `BLOB_READ_WRITE_TOKEN`, then the platform identity (Vercel OIDC)                                                                                |
| `file`, `https` | nothing                                                                                                                                          |

None is printed. In output and errors, the value of `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AZURE_STORAGE_KEY`, `AZURE_STORAGE_SAS_TOKEN`, `BLOB_READ_WRITE_TOKEN` or `VERCEL_OIDC_TOKEN`, and the user and password of a URI, are replaced with `[redacted]`, as written and percent-encoded. A share link that would carry one is refused.

## Serve a store to an agent over MCP

`grovestore mcp <store-uri>` serves the [agent tools](reference.md#agent-tools) over stdio, as an MCP server, for the one store it opens at start. An MCP client such as Claude Code starts it and talks to it. A store that fails to open exits 1 before the server starts.

`mcp` needs two optional packages: `npm install @modelcontextprotocol/sdk@^1.32.3 zod@^4.6.7`. Without them it names that line and exits 1.

It is read-only until you turn more on:

| Option                       | What it does                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------ |
| none                         | Serves `read_blob`, `read_range`, `check_blob` and `list_blobs`.               |
| `--allow-put`                | Also serves `put_text` and `put_bytes`.                                        |
| `--allow-share`              | Also serves `share_blob`.                                                      |
| `--allow-remove`             | Also serves `remove_blob`.                                                     |
| `--max-output-bytes <n>`     | The most bytes of blob content one result carries. Default 8192, at least 256. |
| `--max-share-expires-in <s>` | The longest link `share_blob` signs, in seconds. Default 3600.                 |

A tool the store cannot back, such as `share_blob` on a `file` store, is left out. A tool result never carries a credential: a `share_blob` link that would carry one is an `unsupported` error, and an error result carries only the tool's own safe message, as for the library's tools.

To add it to an MCP client, give the client the command `grovestore` and the arguments `mcp` and the store URI, for example `{ "mcpServers": { "media": { "command": "grovestore", "args": ["mcp", "file:///srv/media"] } } }`, and put the store's credentials in the `env` the client passes to the command. Stored content is untrusted input to a model: a blob can hold text that reads like instructions. Turn on `--allow-put`, `--allow-share` and `--allow-remove` only where that is acceptable.
