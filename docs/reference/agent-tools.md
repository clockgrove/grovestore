# Agent tools

`grovestore mcp <store-uri>` serves one store over stdio. See [Give an agent a store](../recipes/give-an-agent-a-store.md) for setup and [Command line](../command-line.md#serve-a-store-to-an-agent-over-mcp) for the full option list.

The server offers only tools the store supports. Each enabled tool can run without further approval. Leave changes disabled when untrusted blob content could steer the agent.

| Tool | What it does | Present when | On by |
| --- | --- | --- | --- |
| `read_blob` | Reads a blob by hash. | Always. | Default |
| `read_range` | Reads a byte range, not checked against the hash. | The store has `getRangeUnverified`. | Default |
| `check_blob` | Says whether a blob exists, and its size. | Always. | Default |
| `list_blobs` | Lists hashes. | The store has `list`. | Default |
| `put_text` | Stores text. | The store is writable. | `--allow-put` |
| `put_bytes` | Stores bytes. | The store is writable. | `--allow-put` |
| `share_blob` | Signs a time-limited link. | The store has `share`. | `--allow-share` |
| `remove_blob` | Deletes a blob. | The store has `remove`. | `--allow-remove` |

`--max-share-expires-in` limits signed links to 3600 seconds by default. The server refuses links that would expose credentials.

`--max-output-bytes` limits blob content in one answer to 8192 bytes by default. Large text comes back as its first part with `truncated` and a `more` field that names `read_range` and the offset. A range that starts inside a multi-byte character skips to the next whole one, and says so with `skippedBytes`. Binary is described, not dumped: its sniffed type, size and hash.

A failure reaches the model as `{ error: { kind, message } }`. `kind` is a `StoreError` kind and `message` is the tool's own: a fixed message for that kind, or, for `invalid_input`, a note on what in the tool input is not valid. The store's own message is never passed on, so no credential, signed URL or local path reaches the model.
