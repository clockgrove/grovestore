# Agent tools

Give an agent SDK ready-made tools over an open store. Each SDK is an optional peer dependency (with `zod`); the default install has none. The exact install lines are in the [API reference](https://github.com/clockgrove/grovestore/blob/main/docs/reference/agent-tools.md).

## The three calls

- `@clockgrove/grovestore/ai-sdk`: `aiSdkTools(store, options)` returns `{ tools, toolApproval }`. Spread it into `generateText` or `streamText`.
- `@clockgrove/grovestore/openai-agents`: `openAIAgentsTools(store, options)` returns `{ tools }`. Spread it into `new Agent({ ... })`.
- `@clockgrove/grovestore/claude-agent-sdk`: `claudeAgentTools(store, options)` returns `{ mcpServers: { grovestore }, allowedTools }`. Spread it into the `options` of `query({ prompt, options })`. The tools are named `mcp__grovestore__<name>`.

## Options

- `put`, `share`, `remove`: each `false` (default), `true` or `"approval"`. `put` turns on `put_text` and `put_bytes`.
- `maxOutputBytes`: default 8192. Large text comes back as its first part with `truncated` and a `more` field that names `read_range` and the offset; binary is described by type, size and hash.
- `maxShareExpiresInS`: default 3600.

Reading (`read_blob`, `read_range`, `check_blob`, `list_blobs`) is on by default. A tool whose store method is missing, or whose store is read-only, is left out. A failure reaches the model as `{ error: { kind, message } }` with the tool's own message: fixed per kind, or for `invalid_input` a note on what in the tool input is not valid; never the store's own message.

## An MCP server with no code

`grovestore mcp <store-uri>` serves the same tools over stdio to any MCP client, for the one store it opens at start. It is read-only unless given `--allow-put`, `--allow-share` or `--allow-remove`, and takes `--max-output-bytes <n>` (default 8192, at least 256) and `--max-share-expires-in <s>` (default 3600). It needs `npm install @modelcontextprotocol/sdk@^1.32.3 zod@^4.6.7`, and without them it names that line and exits 1. A client has no per-call approval here, so allow only what the model may do unasked. See [the command line](https://github.com/clockgrove/grovestore/blob/main/docs/command-line.md#serve-a-store-to-an-agent-over-mcp).

## Approval

- `ai-sdk`: the result holds a `tool-approval-request` part with an `approvalId`. Call again with the prior messages, `result.response.messages` and a `tool` message holding `{ type: "tool-approval-response", approvalId, approved }`.
- `openai-agents`: read `result.interruptions`, call `result.state.approve(item)` or `reject(item)`, then `run(agent, result.state)`.
- `claude-agent-sdk`: an `"approval"` tool is left out of `allowedTools`, so Claude Code asks the app's `canUseTool` before each call. A permission mode that skips asking, such as `bypassPermissions`, skips it too.

## Untrusted content

Stored content is untrusted input to a model. A blob can hold text that reads like instructions. The tool descriptions tell the model so, but keep `put`, `share` and `remove` behind `"approval"` wherever a blob's text could steer the agent.
