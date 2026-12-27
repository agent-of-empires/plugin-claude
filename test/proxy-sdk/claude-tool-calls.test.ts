// The real Claude tool-call interpreter through the real proxy.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createClaudeToolCalls } from "../../src/interpreters/claude-tool-calls";
import { start, tempDir } from "./harness";
import { envelope } from "./schema";

type Update = { toolCallId: string; _meta?: { aoe?: { after_adapter_sequence?: number } } };

const sourceLine = (update: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } });

async function run(lines: string[]) {
  const file = join(tempDir(), "out.ndjson");
  writeFileSync(file, lines.map((l) => `${l}\n`).join(""));
  const h = start(["emit", file, "0"], { interpreters: [createClaudeToolCalls()] });
  h.input.end();
  await h.done;
  const out = h.lines();
  return { out, updates: out.map((l) => (JSON.parse(l) as { params: { update: Update } }).params.update) };
}

describe("claude tool calls through the proxy", () => {
  it("sends one tool_call, annotated in place with no anchor", async () => {
    const update = { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read", _meta: { claudeCode: { parentToolUseId: "p" } } };
    const { updates } = await run([sourceLine(update)]);

    expect(updates).toEqual([{ ...update, _meta: { claudeCode: { parentToolUseId: "p" }, aoe: { parent_tool_call: "p", v: 4, key: expect.any(String) } } }]);
    expect(envelope(updates[0]._meta?.aoe), JSON.stringify(envelope.errors)).toBe(true);
  });

  it("sends a heartbeat once, ephemeral, and anchors the next emission after it", async () => {
    const heartbeat = sourceLine({ sessionUpdate: "tool_call_update", toolCallId: "t1-heartbeat-1" });
    const write = sourceLine({ sessionUpdate: "tool_call_update", toolCallId: "t1", _meta: { claudeCode: { toolResponse: { type: "create", filePath: "/f", content: "x" } } } });
    const { out, updates } = await run([heartbeat, write]);

    expect(updates.map((u) => u.toolCallId)).toEqual(["t1-heartbeat-1", "t1", "t1"]);
    expect(updates[0]._meta).toEqual({ aoe: { ephemeral: true, v: 4, key: expect.any(String) } });
    expect(out[1]).toBe(write);
    expect(updates[2]._meta?.aoe?.after_adapter_sequence).toBe(2);
  });
});
