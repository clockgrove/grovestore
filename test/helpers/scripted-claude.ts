import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ClaudeRequest {
  stream?: boolean;
  tools?: { name: string }[];
  messages?: { content: string | ToolResultBlock[] }[];
}
interface ToolResultBlock {
  type: string;
  tool_use_id: string;
  is_error?: boolean;
  content?: string | { text?: string }[];
}

export type ScriptedTurn =
  { text: string } | { toolUse: { id: string; name: string; input: Record<string, unknown> } };

export interface ScriptedClaude {
  url: string;
  requests: ClaudeRequest[];
  /** The tool_result blocks the model received in the last user message of each request. */
  toolResults(): { tool_use_id: string; is_error?: boolean; text: string }[];
  close(): Promise<void>;
}

function message(turn: ScriptedTurn) {
  const content =
    "text" in turn ? [{ type: "text", text: turn.text }] : [{ type: "tool_use", ...turn.toolUse }];
  return {
    id: "msg_scripted",
    type: "message",
    role: "assistant",
    model: "scripted",
    content,
    stop_reason: "text" in turn ? "end_turn" : "tool_use",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
}

function sse(turn: ScriptedTurn): string {
  const m = message(turn);
  const events: [string, unknown][] = [
    ["message_start", { type: "message_start", message: { ...m, content: [], stop_reason: null } }],
  ];
  if ("text" in turn) {
    events.push(
      [
        "content_block_start",
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      ],
      [
        "content_block_delta",
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: turn.text } },
      ],
    );
  } else {
    const block = turn.toolUse;
    events.push(
      [
        "content_block_start",
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        },
      ],
      [
        "content_block_delta",
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        },
      ],
    );
  }
  events.push(
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: m.stop_reason, stop_sequence: null },
        usage: { output_tokens: 5 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  );
  return events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join("");
}

/** A local Messages API that answers each model call with the next scripted turn. */
export async function scriptedClaude(turns: ScriptedTurn[]): Promise<ScriptedClaude> {
  const requests: ClaudeRequest[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0];
      if (req.method !== "POST" || path !== "/v1/messages") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"input_tokens":10}');
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      const turn = turns[Math.min(next++, turns.length - 1)] ?? { text: "" };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse(turn));
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(message(turn)));
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    toolResults() {
      const out: ReturnType<ScriptedClaude["toolResults"]> = [];
      const seen = new Set<string>();
      for (const body of requests)
        for (const m of body.messages ?? [])
          for (const b of Array.isArray(m.content) ? m.content : [])
            if (b.type === "tool_result" && !seen.has(b.tool_use_id)) {
              seen.add(b.tool_use_id);
              const text = Array.isArray(b.content)
                ? b.content.map((c) => c.text ?? "").join("")
                : String(b.content ?? "");
              out.push({
                tool_use_id: b.tool_use_id,
                ...(b.is_error ? { is_error: true } : {}),
                text,
              });
            }
      return out;
    },
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
}
