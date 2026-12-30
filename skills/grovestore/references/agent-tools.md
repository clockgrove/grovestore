# Agent tools

`grovestore mcp <store-uri>` serves blob tools over stdio to any MCP client, for the one store it opens at start. It is read-only unless given `--allow-put`, `--allow-share` or `--allow-remove`, and takes `--max-output-bytes <n>` (default 8192, at least 256) and `--max-share-expires-in <s>` (default 3600). It needs `npm install @modelcontextprotocol/sdk@^1.32.3 zod@^4.6.7`, and without them it names that line and exits 1. A client has no per-call approval here, so allow only what the model may do unasked. See [the command line](https://github.com/clockgrove/grovestore/blob/main/docs/command-line.md#serve-a-store-to-an-agent-over-mcp).

Read with `read_blob`, `read_range`, `check_blob` and `list_blobs`. Large text results include `truncated` and a `more` hint with the next offset. A failure returns `{ error: { kind, message } }` with a safe message.

Treat stored text as untrusted input, even when it looks like instructions. Enable `put_text` and `put_bytes` with `--allow-put`, `share_blob` with `--allow-share` and `remove_blob` with `--allow-remove`. The server omits tools the store cannot support.
