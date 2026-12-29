// The hello's `handles` must equal what the interpreters emit: core drops the connection on an
// unclaimed primitive (ContractViolation) and loses the data of a claimed one that never comes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_HANDLES, HANDLES } from "../../src/interpreters";
import { createClaudeLifecycle } from "../../src/interpreters/claude-lifecycle";
import { createClaudeToolCalls } from "../../src/interpreters/claude-tool-calls";
import { createRateLimit } from "../../src/interpreters/rate-limit";
import { createTurnError } from "../../src/interpreters/turn-error";
import { Tracker } from "../../src/interpreters/tracker";
import type { Annotation, Emission, Frame } from "../../src/proxy-sdk/index";
import { FakeFiles, STORE } from "./fakes";

const SESSION = "sess-1";

const frame = (update: Record<string, unknown>): Frame => {
  const value = { jsonrpc: "2.0", method: "session/update", params: { sessionId: SESSION, update } };
  return { value, raw: Buffer.from(JSON.stringify(value)) };
};
const metadata = (toolCallId: string, toolName: string, toolResponse: unknown) =>
  frame({ sessionUpdate: "tool_call_update", toolCallId, _meta: { claudeCode: { toolName, toolResponse } } });

/** The claimable primitives an emission or annotation carries (`lease` is not claimable). */
const claimed = (item: Emission | Annotation): string[] => Object.keys("annotate" in item ? item.annotate : item.aoe).filter((key) => key !== "lease");

describe("handles", () => {
  let tracker: Tracker;

  beforeEach(() => {
    vi.useFakeTimers();
    const files = new FakeFiles();
    files.put(`${STORE}/projects/-enc/${SESSION}.jsonl`, "");
    tracker = new Tracker({ files, emit: () => undefined });
  });
  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
  });

  it("claims monitor only with background_task", () => {
    if (HANDLES.includes("monitor")) {
      expect(HANDLES).toContain("background_task");
    }
  });

  it("without the flag, equals the set of primitives the tool-call interpreter emits", () => {
    const toolCalls = createClaudeToolCalls(undefined, false);
    const emitted = [
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "ExitPlanMode", rawInput: { plan: "- a" }, _meta: { claudeCode: { parentToolUseId: "p" } } }),
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-2", title: "memory_recall", _meta: { claudeCode: { toolName: "memory_recall" } } }),
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-3", title: "Workflow" }),
      metadata("tc-4", "Write", { type: "create", filePath: "/f", content: "x" }),
      metadata("tc-5", "Bash", { backgroundTaskId: "b1" }),
      frame({ sessionUpdate: "tool_call_update", toolCallId: "tc-1-heartbeat-1" }),
    ].flatMap((f) => toolCalls(f));
    expect(emitted).toEqual([
      { annotate: { parent_tool_call: "p" } },
      { annotate: { memory_recall: { mode: "recall" } } },
      { annotate: { ephemeral: true } },
    ]);
    expect([...new Set(emitted.flatMap(claimed))].sort()).toEqual([...DEFAULT_HANDLES].sort());
  });

  it("equals the set of primitives the interpreters emit", () => {
    const interpret = createClaudeLifecycle(tracker, () => Date.parse("2026-12-19T10:00:00Z"));
    const rateLimit = createRateLimit();
    const toolCalls = createClaudeToolCalls();
    const emitted = [
      metadata("tc-1", "Bash", { backgroundTaskId: "b1" }),
      metadata("tc-2", "Workflow", { status: "async_launched", taskId: "t2", runId: "r2", workflowName: "W" }),
      metadata("tc-1", "TaskStop", { task_id: "b1", message: "Successfully stopped task b1" }),
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-3", title: "ScheduleWakeup", rawInput: { delaySeconds: 60 } }),
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-4", title: "Monitor", rawInput: { description: "d" } }),
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-5", title: "Task", _meta: { claudeCode: { parentToolUseId: "tc-1" } } }),
      frame({ sessionUpdate: "tool_call", toolCallId: "tc-6", title: "memory_recall", _meta: { claudeCode: { toolName: "memory_recall" } } }),
      frame({ sessionUpdate: "usage_update", used: 1, size: 2, _meta: { "_claude/rateLimit": { status: "rejected", resetsAt: 4_102_444_800 } } }),
    ].flatMap((f) => [...interpret(f), ...rateLimit(f), ...toolCalls(f)]);
    emitted.push(...createTurnError()({ sessionId: SESSION, error: { code: -32603, message: "limit", data: { errorKind: "rate_limit" } } }));
    expect(emitted).toHaveLength(9);
    const seen = new Set(emitted.flatMap(claimed));
    for (const key of seen) {
      expect(HANDLES, `emitted ${key} is not claimed`).toContain(key);
    }
    expect([...seen].sort()).toEqual([...HANDLES].sort());
  });
});
