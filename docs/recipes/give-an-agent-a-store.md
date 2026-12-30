# Give an agent a store

Start with a local folder and a single blob. Install GroveStore and the two optional packages for its MCP server in the same project.

```sh
npm install @clockgrove/grovestore
npm install @modelcontextprotocol/sdk@^1.32.3 zod@^4.6.7
```

Run this program from the project directory to put a short note in the store. It prints the command to give your MCP client and the hash to ask for.

```ts
import { pathToFileURL } from "node:url";
import { openBlobStore } from "@clockgrove/grovestore";

const uri = pathToFileURL("./notes").href;
const store = await openBlobStore(uri);
const hash = await store.put("The upload finished.");
console.log("grovestore mcp", uri); // grovestore mcp <...>
console.log(hash); // <...>
```

Configure the client to start the project's `grovestore` executable with two arguments, `mcp` and the printed file URI. For example, `grovestore mcp file:///srv/notes` serves the folder `/srv/notes` over standard input and output.

Ask the agent to call `read_blob` with the printed hash. The result includes the text “The upload finished.” The agent can also call `list_blobs` to find hashes.

The server starts with read access only. Treat stored text as untrusted data, even when it looks like instructions. Add `--allow-put` only if the agent may write without asking. Sharing and removal have [separate flags](../command-line.md#serve-a-store-to-an-agent-over-mcp). See [Agent tools](../reference/agent-tools.md) for results and limits.
