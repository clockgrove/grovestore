import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { ModelMessage } from "ai";
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { aiSdkTools } from "../src/agent-tools-ai.ts";
import { openBlobStore } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function calls(...list: { id: string; name: string; input: unknown }[]) {
  return {
    content: list.map((c) => ({
      type: "tool-call" as const,
      toolCallId: c.id,
      toolName: c.name,
      input: JSON.stringify(c.input),
    })),
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    usage,
    warnings: [],
  };
}

const answer = {
  content: [{ type: "text" as const, text: "done" }],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage,
  warnings: [],
};

function scripted(...results: (typeof answer | ReturnType<typeof calls>)[]) {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => results[i++] ?? answer,
  });
}

/** The JSON values of the tool results in the prompt the model was given on call `n`. */
function toolResults(model: MockLanguageModelV4, n: number): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const message of model.doGenerateCalls[n]?.prompt ?? [])
    if (message.role === "tool")
      for (const part of message.content)
        if (part.type === "tool-result" && part.output.type === "json")
          out.push(part.output.value as Record<string, unknown>);
  return out;
}

const hashOf = async (text: string) => (await openBlobStore("memory:")).put(text);

describe("aiSdkTools selection", () => {
  it("offers read tools by default", async () => {
    const store = await openBlobStore("memory:");
    const { tools, toolApproval } = aiSdkTools(store);
    assert.deepEqual(Object.keys(tools), ["read_blob", "read_range", "check_blob", "list_blobs"]);
    assert.deepEqual(Object.values(toolApproval), Array(4).fill("not-applicable"));
  });

  it("leaves out write tools of a readonly store", async () => {
    const store = (await openBlobStore("memory:")).readonly();
    const names = Object.keys(aiSdkTools(store, { put: true, remove: true, share: true }).tools);
    assert.deepEqual(names, ["read_blob", "read_range", "check_blob", "list_blobs"]);
  });

  it("marks the groups that ask for approval", async () => {
    const store = await openBlobStore("memory:");
    const { toolApproval } = aiSdkTools(store, { put: true, remove: "approval" });
    assert.equal(toolApproval.remove_blob, "user-approval");
    assert.equal(toolApproval.put_text, "not-applicable");
  });
});

describe("aiSdkTools through generateText", () => {
  it("puts then reads, and the model sees the results", async () => {
    const store = await openBlobStore("memory:");
    const hash = await hashOf("hello grove");
    const model = scripted(
      calls({ id: "a", name: "put_text", input: { text: "hello grove" } }),
      calls({ id: "b", name: "read_blob", input: { hash } }),
    );
    const result = await generateText({
      model,
      prompt: "store and read",
      ...aiSdkTools(store, { put: true }),
      stopWhen: stepCountIs(5),
    });
    assert.equal(result.text, "done");
    assert.deepEqual(toolResults(model, 1), [{ hash, size: 11 }]);
    assert.deepEqual(toolResults(model, 2)[1], { hash, size: 11, text: "hello grove" });
    assert.equal(await store.get(hash).then((b) => new TextDecoder().decode(b)), "hello grove");
  });

  it("reports a failure to the model as an error result", async () => {
    const store = await openBlobStore("memory:");
    const model = scripted(calls({ id: "a", name: "read_blob", input: { hash: "ab".repeat(32) } }));
    await generateText({
      model,
      prompt: "read",
      ...aiSdkTools(store),
      stopWhen: stepCountIs(3),
    });
    const [failed] = toolResults(model, 1);
    const error = failed?.error as { kind: string; message: string };
    assert.equal(error.kind, "not_found");
    assert.match(error.message, /No blob/);
  });

  it("cuts a large blob to maxOutputBytes with a note on how to read on", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("x".repeat(2000));
    const model = scripted(calls({ id: "a", name: "read_blob", input: { hash } }));
    await generateText({
      model,
      prompt: "read",
      ...aiSdkTools(store, { maxOutputBytes: 300 }),
      stopWhen: stepCountIs(3),
    });
    const [read] = toolResults(model, 1) as { text: string; truncated: boolean; more: string }[];
    assert.equal(read?.text.length, 300);
    assert.equal(read?.truncated, true);
    assert.match(read?.more ?? "", /read_range/);
  });
});

describe("aiSdkTools approval", () => {
  async function ask() {
    const dir = await tempDir("ai-sdk");
    dirs.push(dir);
    const store = await openBlobStore(pathToFileURL(`${dir}/`).href);
    const hash = await store.put("keep me");
    const model = scripted(calls({ id: "r1", name: "remove_blob", input: { hash } }));
    const settings = { model, ...aiSdkTools(store, { remove: "approval" }) };
    const first = await generateText({
      ...settings,
      prompt: "remove it",
      stopWhen: stepCountIs(4),
    });
    const request = first.content.find((part) => part.type === "tool-approval-request");
    assert.ok(request && request.type === "tool-approval-request");
    const messages: ModelMessage[] = [
      { role: "user", content: "remove it" },
      ...first.response.messages,
    ];
    const respond = (approved: boolean) =>
      generateText({
        ...settings,
        messages: [
          ...messages,
          {
            role: "tool",
            content: [{ type: "tool-approval-response", approvalId: request.approvalId, approved }],
          },
        ],
        stopWhen: stepCountIs(4),
      });
    return { store, hash, model, respond, request };
  }

  it("stops for approval, then removes once approved", async () => {
    const { store, hash, model, respond, request } = await ask();
    assert.equal(request.toolCall.toolName, "remove_blob");
    assert.equal(model.doGenerateCalls.length, 1);
    await store.stat(hash);
    await respond(true);
    await assert.rejects(store.stat(hash), { kind: "not_found" });
  });

  it("keeps the blob when denied", async () => {
    const { store, hash, respond } = await ask();
    await respond(false);
    assert.equal((await store.stat(hash)).size, 7);
  });
});
