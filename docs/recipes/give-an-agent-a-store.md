# Give an agent a store

`aiSdkTools` gives the Vercel AI SDK tools over a store: read, range, check and list by default. Install the SDK first (see [Agent tools](../reference/agent-tools.md)). This program scripts the model so it runs with no provider: it calls `read_blob` with a hash, then answers. A real app passes its provider's model in place of `MockLanguageModelV4`.

```ts
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { openBlobStore } from "@clockgrove/grovestore";
import { aiSdkTools } from "@clockgrove/grovestore/ai-sdk";

const store = await openBlobStore("memory:");
const hash = await store.put("hello grove");

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const steps = [
  {
    content: [
      {
        type: "tool-call" as const,
        toolCallId: "a",
        toolName: "read_blob",
        input: JSON.stringify({ hash }),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    usage,
    warnings: [],
  },
  {
    content: [{ type: "text" as const, text: "The blob says hello grove." }],
    finishReason: { unified: "stop" as const, raw: undefined },
    usage,
    warnings: [],
  },
];
let next = 0;
const model = new MockLanguageModelV4({ doGenerate: async () => steps[next++] ?? steps[1]! });

const agent = aiSdkTools(store);
console.log(Object.keys(agent.tools).join(" ")); // read_blob read_range check_blob list_blobs

const result = await generateText({
  model,
  prompt: "What is in the blob?",
  ...agent,
  stopWhen: stepCountIs(3),
});
console.log(result.text); // The blob says hello grove.
```

The tools return a blob's text, or for binary a description with its type, size and hash. Content the model reads is untrusted: keep `put`, `share` and `remove` off, or set them to `"approval"`, wherever a blob's text could steer the agent.
