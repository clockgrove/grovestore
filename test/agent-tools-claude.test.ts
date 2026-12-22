import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { claudeAgentTools } from "../src/agent-tools-claude.ts";
import type { StoreToolsOptions } from "../src/agent-tools-claude.ts";
import type { BlobStore, ReadonlyBlobStore } from "../src/blob-store.ts";
import { openBlobStore } from "../src/blob-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import type { ScriptedTurn } from "./helpers/scripted-claude.ts";
import { scriptedClaude } from "./helpers/scripted-claude.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const TIMEOUT = { timeout: 60_000 };
const P = "mcp__grovestore__";

async function run(
  store: BlobStore | ReadonlyBlobStore,
  options: StoreToolsOptions,
  turns: ScriptedTurn[],
  canUseTool?: CanUseTool,
) {
  const server = await scriptedClaude(turns);
  const config = await tempDir("claude");
  dirs.push(config);
  let stderr = "";
  let init: { tools?: string[] } = {};
  try {
    for await (const m of query({
      prompt: "go",
      options: {
        ...claudeAgentTools(store, options),
        tools: [],
        settingSources: [],
        maxTurns: 4,
        ...(canUseTool ? { canUseTool } : {}),
        stderr: (d) => {
          stderr += d;
        },
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: server.url,
          ANTHROPIC_API_KEY: "test",
          CLAUDE_CONFIG_DIR: config,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    })) {
      if (m.type === "system" && m.subtype === "init") init = m as { tools?: string[] };
    }
  } catch (e) {
    throw new Error(`${e instanceof Error ? e.message : e}\n${stderr}`);
  }
  const results = server.toolResults();
  const requests = server.requests;
  await server.close();
  return { init, results, requests };
}

const use = (id: string, name: string, input: Record<string, unknown>): ScriptedTurn => ({
  toolUse: { id, name: P + name, input },
});
const at = <T>(list: T[], i: number): T => {
  const found = list[i];
  assert.ok(found, `item ${i}`);
  return found;
};
const done: ScriptedTurn = { text: "done" };
const grovestoreTools = (names: string[]) =>
  names.filter((n) => n.startsWith(P)).map((n) => n.slice(P.length));

describe("claudeAgentTools", () => {
  it("allows read tools only by default and leaves out approval tools", async () => {
    const store = await openBlobStore("memory:");
    const plain = claudeAgentTools(store);
    assert.deepEqual(plain.allowedTools, [
      `${P}read_blob`,
      `${P}read_range`,
      `${P}check_blob`,
      `${P}list_blobs`,
    ]);
    assert.deepEqual(Object.keys(plain.mcpServers), ["grovestore"]);
    const asked = claudeAgentTools(store, { put: "approval", remove: true });
    assert.ok(!asked.allowedTools.includes(`${P}put_text`));
    assert.ok(asked.allowedTools.includes(`${P}remove_blob`));
  });

  it("exposes read tools only, and none that write on a readonly store", TIMEOUT, async () => {
    const store = await openBlobStore("memory:");
    const a = await run(store, {}, [done]);
    assert.deepEqual(grovestoreTools(a.init.tools ?? []).sort(), [
      "check_blob",
      "list_blobs",
      "read_blob",
      "read_range",
    ]);
    const b = await run(store.readonly(), { put: true, remove: true, share: true }, [done]);
    assert.deepEqual(grovestoreTools(b.init.tools ?? []).sort(), [
      "check_blob",
      "list_blobs",
      "read_blob",
      "read_range",
    ]);
  });

  it(
    "puts then reads a blob through the model's tool calls, and reports a failure as an error",
    TIMEOUT,
    async () => {
      const store = await openBlobStore("memory:");
      const absent = "ab".repeat(32);
      const first = await run(store, { put: true }, [
        use("toolu_1", "put_text", { text: "hello tools" }),
        done,
      ]);
      const put = JSON.parse(at(first.results, 0).text);
      assert.match(put.hash, /^[0-9a-f]{64}$/);
      assert.equal(await store.has(put.hash), true);

      const second = await run(store, { put: true }, [
        use("toolu_1", "read_blob", { hash: put.hash }),
        use("toolu_2", "read_blob", { hash: absent }),
        done,
      ]);
      const ok = at(second.results, 0);
      const bad = at(second.results, 1);
      assert.equal(ok.is_error, undefined);
      assert.equal(JSON.parse(ok.text).hash, put.hash);
      assert.match(ok.text, /hello tools/);
      assert.equal(bad.is_error, true);
      const failure = JSON.parse(bad.text).error;
      assert.equal(failure.kind, "not_found");
      assert.match(failure.message, /No blob with that hash/);
    },
  );

  it(
    "asks canUseTool for approval tools; deny keeps the blob, allow removes it",
    TIMEOUT,
    async () => {
      const store = await openBlobStore("memory:");
      const hash = await store.put("keep me");
      const asked: string[] = [];
      const deny: CanUseTool = async (name) => {
        asked.push(name);
        return { behavior: "deny", message: "not allowed" };
      };
      const denied = await run(
        store,
        { remove: "approval" },
        [use("toolu_1", "remove_blob", { hash }), done],
        deny,
      );
      assert.deepEqual(asked, [`${P}remove_blob`]);
      assert.equal(at(denied.results, 0).is_error, true);
      assert.match(at(denied.results, 0).text, /not allowed/);
      assert.equal(await store.has(hash), true);

      const allow: CanUseTool = async (name, input) => {
        asked.push(name);
        return { behavior: "allow", updatedInput: input };
      };
      await run(
        store,
        { remove: "approval" },
        [use("toolu_1", "remove_blob", { hash }), done],
        allow,
      );
      assert.equal(asked.length, 2);
      assert.equal(await store.has(hash), false);
    },
  );
});
