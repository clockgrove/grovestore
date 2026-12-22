import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Model, ModelRequest, ModelResponse } from "@openai/agents";
import { Agent, run, setTracingDisabled, Usage } from "@openai/agents";
import { openAIAgentsTools } from "../src/agent-tools-openai.ts";
import type { BlobStore, ReadonlyBlobStore } from "../src/blob-store.ts";
import { openBlobStore } from "../src/blob-store.ts";

setTracingDisabled(true);

type Step = { name: string; args: unknown } | string;

function scripted(steps: Step[]): Model & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let next = 0;
  return {
    requests,
    async getResponse(request): Promise<ModelResponse> {
      requests.push(request);
      const step = steps[next++] as Step;
      const output =
        typeof step === "string"
          ? [
              {
                type: "message" as const,
                role: "assistant" as const,
                status: "completed" as const,
                content: [{ type: "output_text" as const, text: step }],
              },
            ]
          : [
              {
                type: "function_call" as const,
                callId: `call_${next}`,
                name: step.name,
                status: "completed" as const,
                arguments: JSON.stringify(step.args),
              },
            ];
      return { usage: new Usage(), output };
    },
    getStreamedResponse() {
      throw new Error("not scripted");
    },
  };
}

function results(model: { requests: ModelRequest[] }): unknown[] {
  const last = model.requests[model.requests.length - 1]?.input;
  assert.ok(Array.isArray(last));
  return last
    .filter((item) => item.type === "function_call_result")
    .map((item) => {
      const output = (item as { output: unknown }).output as { text?: string } | string;
      return JSON.parse(typeof output === "string" ? output : (output.text as string));
    });
}

const agentFor = (model: Model, tools: object) =>
  new Agent({ name: "helper", instructions: "Use the tools.", model, ...tools });

describe("openAIAgentsTools", () => {
  it("offers read tools by default and honours a readonly store", async () => {
    const store = await openBlobStore("memory:");
    const names = (o?: object, s: BlobStore | ReadonlyBlobStore = store) =>
      openAIAgentsTools(s, o).tools.map((t) => t.name);
    assert.deepEqual(names(), ["read_blob", "read_range", "check_blob", "list_blobs"]);
    assert.ok(
      !names({ put: true, share: true, remove: true }, store.readonly()).includes("put_text"),
    );
  });

  it("puts then reads through run()", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("hello");
    const model = scripted([
      { name: "put_text", args: { text: "hello" } },
      { name: "read_blob", args: { hash } },
      "done",
    ]);
    const result = await run(agentFor(model, openAIAgentsTools(store, { put: true })), "go");
    assert.equal(result.finalOutput, "done");
    assert.deepEqual(results(model), [
      { hash, size: 5 },
      { hash, size: 5, text: "hello" },
    ]);
    assert.equal(new TextDecoder().decode(await store.get(hash)), "hello");
  });

  it("approval pauses remove_blob until approved, and a rejection keeps the blob", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("bye");
    const tools = openAIAgentsTools(store, { remove: "approval" });
    const model = scripted([{ name: "remove_blob", args: { hash } }, "ok"]);
    const agent = agentFor(model, tools);
    const paused = await run(agent, "go");
    assert.equal(paused.interruptions?.length, 1);
    assert.equal((await store.stat(hash)).size, 3);
    paused.state.approve(paused.interruptions?.[0] as never);
    const done = await run(agent, paused.state);
    assert.equal(done.finalOutput, "ok");
    await assert.rejects(store.stat(hash));

    const kept = await store.put("keep");
    const model2 = scripted([{ name: "remove_blob", args: { hash: kept } }, "no"]);
    const agent2 = agentFor(model2, tools);
    const paused2 = await run(agent2, "go");
    paused2.state.reject(paused2.interruptions?.[0] as never);
    await run(agent2, paused2.state);
    assert.equal((await store.stat(kept)).size, 4);
  });

  it("reports a failed call to the model as JSON", async () => {
    const store = await openBlobStore("memory:");
    const model = scripted([{ name: "read_blob", args: { hash: "a".repeat(64) } }, "ok"]);
    await run(agentFor(model, openAIAgentsTools(store)), "go");
    const [res] = results(model) as { error: { kind: string; message: string } }[];
    assert.equal(res?.error.kind, "not_found");
    assert.match(res?.error.message ?? "", /No blob/);
  });

  it("truncates large text to maxOutputBytes", async () => {
    const store = await openBlobStore("memory:");
    const hash = await store.put("x".repeat(5000));
    const model = scripted([{ name: "read_blob", args: { hash } }, "ok"]);
    await run(agentFor(model, openAIAgentsTools(store, { maxOutputBytes: 256 })), "go");
    const [res] = results(model) as { text: string; truncated: boolean; more: string }[];
    assert.equal(res?.text.length, 256);
    assert.equal(res?.truncated, true);
    assert.ok(res?.more);
  });
});
