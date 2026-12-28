import { afterEach, describe, expect, it, vi } from "vitest";
import { buildInterpreters } from "../../src/interpreters";
import type { Frame } from "../../src/proxy-sdk/index";

describe("stdin EOF", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opens the load window for a final session/load without LF", () => {
    vi.stubEnv("AOE_CLAUDE_INTERPRETERS", "1");
    const endListeners = process.stdin.listenerCount("end");
    const built = buildInterpreters(null, { command: "node", args: [], emit: () => {} });
    try {
      const load = { jsonrpc: "2.0", id: 1, method: "session/load", params: { sessionId: "s1" } };
      process.stdin.emit("data", Buffer.from(JSON.stringify(load)));
      process.stdin.emit("end");

      const update = { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "ScheduleWakeup", rawInput: { delaySeconds: 60 } };
      const value = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } };
      const frame: Frame = { value, raw: Buffer.from(JSON.stringify(value)) };
      expect(built.interpreters[0](frame)).toEqual([]);
    } finally {
      built.dispose();
    }
    expect(process.stdin.listenerCount("end")).toBe(endListeners);
  });
});
