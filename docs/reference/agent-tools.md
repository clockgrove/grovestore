# Agent tools

Three entry points give an agent SDK ready-made tools over an open store. Each SDK is an optional peer dependency, so the default install carries none of them. Install the one you use:

- `ai-sdk`: `npm install ai@^7.1.16 zod@^4.6.7`
- `openai-agents`: `npm install @openai/agents@^0.24.0 zod@^4.6.7`
- `claude-agent-sdk`: `npm install @anthropic-ai/claude-agent-sdk@^0.3.353 zod@^4.6.7`

| Entry | Call | Returns | Spread into |
| --- | --- | --- | --- |
| `@clockgrove/grovestore/ai-sdk` | `aiSdkTools(store, options)` | `{ tools, toolApproval }` | `generateText` or `streamText` |
| `@clockgrove/grovestore/openai-agents` | `openAIAgentsTools(store, options)` | `{ tools }` | `new Agent({ ... })` |
| `@clockgrove/grovestore/claude-agent-sdk` | `claudeAgentTools(store, options)` | `{ mcpServers: { grovestore }, allowedTools }` | `options` of `query({ prompt, options })` |

`options` is `StoreToolsOptions`, a type each entry exports:

| Field | Default | Meaning |
| --- | --- | --- |
| `put` | `false` | `true` turns on `put_text` and `put_bytes`; `"approval"` turns them on behind approval. |
| `share` | `false` | The same for `share_blob`. |
| `remove` | `false` | The same for `remove_blob`. |
| `maxOutputBytes` | `8192` | The most bytes of blob content one result carries. |
| `maxShareExpiresInS` | `3600` | The longest link `share_blob` signs, in seconds. |

| Tool | What it does | Present when | On by |
| --- | --- | --- | --- |
| `read_blob` | Reads a blob by hash. | Always. | Default |
| `read_range` | Reads a byte range, not checked against the hash. | The store has `getRangeUnverified`. | Default |
| `check_blob` | Says whether a blob exists, and its size. | Always. | Default |
| `list_blobs` | Lists hashes. | The store has `list`. | Default |
| `put_text` | Stores text. | The store is writable. | `put` |
| `put_bytes` | Stores bytes. | The store is writable. | `put` |
| `share_blob` | Signs a time-limited link. | The store has `share`. | `share` |
| `remove_blob` | Deletes a blob. | The store has `remove`. | `remove` |

Output is bounded to `maxOutputBytes`. Large text comes back as its first part with `truncated` and a `more` field that names `read_range` and the offset. A range that starts inside a multi-byte character skips to the next whole one, and says so with `skippedBytes`. Binary is described, not dumped: its sniffed type, size and hash.

A failure reaches the model as `{ error: { kind, message } }`. `kind` is a `StoreError` kind and `message` is the tool's own: a fixed message for that kind, or, for `invalid_input`, a note on what in the tool input is not valid. The store's own message is never passed on, so no credential, signed URL or local path reaches the model.

A tool set to `"approval"` waits for a person, in the way each SDK does it:

- `ai-sdk`: the result holds a `tool-approval-request` part with an `approvalId`. Call again with the messages `[...prior, ...result.response.messages, { role: "tool", content: [{ type: "tool-approval-response", approvalId, approved }] }]`.
- `openai-agents`: the run ends with `result.interruptions`. Call `result.state.approve(item)` or `result.state.reject(item)` for each, then `run(agent, result.state)`.
- `claude-agent-sdk`: the tools are named `mcp__grovestore__<name>`. A tool set to `"approval"` is left out of `allowedTools`, so Claude Code asks your `canUseTool` before each call. A permission mode that skips asking, such as `bypassPermissions`, skips it too.

Stored content is untrusted input to a model. A blob can hold text that reads like instructions, and the tool descriptions tell the model so. Even so, keep `put`, `share` and `remove` behind `"approval"` wherever a blob's text could steer the agent. A worked program is in [Give an agent a store](../recipes/give-an-agent-a-store.md). To serve the same tools to an MCP client with no code, run `grovestore mcp`: see [Command line](../command-line.md#serve-a-store-to-an-agent-over-mcp).
