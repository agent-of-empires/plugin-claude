import { describe, expect, it } from "vitest";
import { LoadWindow, sniffLines } from "../../src/interpreters/load-window";

const load = (id: unknown, sessionId: unknown, method = "session/load") => JSON.stringify({ jsonrpc: "2.0", id, method, params: { sessionId, cwd: "/w", mcpServers: [] } });

describe("LoadWindow", () => {
  it("is loading from the session/load request until the response with its id", () => {
    const window = new LoadWindow();
    expect(window.isLoading("s1")).toBe(false);
    window.onClientLine(load(7, "s1"));
    expect(window.isLoading("s1")).toBe(true);
    expect(window.isLoading("s2")).toBe(false);
    // Neither a notification nor an agent request that reuses the id closes it.
    window.onAgentFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } });
    window.onAgentFrame({ jsonrpc: "2.0", id: 7, method: "fs/read_text_file", params: {} });
    window.onAgentFrame({ jsonrpc: "2.0", id: 8, result: {} });
    expect(window.isLoading("s1")).toBe(true);
    window.onAgentFrame({ jsonrpc: "2.0", id: 7, result: {} });
    expect(window.isLoading("s1")).toBe(false);
  });

  it("closes the window on an error response too, and tells ids apart by type", () => {
    const window = new LoadWindow();
    window.onClientLine(load("7", "s1"));
    window.onAgentFrame({ jsonrpc: "2.0", id: 7, result: {} });
    expect(window.isLoading("s1")).toBe(true);
    window.onAgentFrame({ jsonrpc: "2.0", id: "7", error: { code: -32000, message: "no such session" } });
    expect(window.isLoading("s1")).toBe(false);
  });

  it("tracks overlapping loads of different sessions", () => {
    const window = new LoadWindow();
    window.onClientLine(load(1, "a"));
    window.onClientLine(load(2, "b"));
    window.onAgentFrame({ jsonrpc: "2.0", id: 1, result: {} });
    expect(window.isLoading("a")).toBe(false);
    expect(window.isLoading("b")).toBe(true);
  });

  it("recognizes a method name that the JSON escapes", () => {
    for (const method of String.raw`session\/load session\u002fload \u0073ession/load`.split(" ")) {
      const window = new LoadWindow();
      window.onClientLine(`{"jsonrpc":"2.0","id":1,"method":"${method}","params":{"sessionId":"s1"}}`);
      expect(window.isLoading("s1"), method).toBe(true);
    }
  });

  it("names the open prompt of a session, which replaces an older one with no response", () => {
    const window = new LoadWindow();
    expect(window.openPrompt("s1")).toBeNull();
    window.onClientLine(load(1, "s1", "session/prompt"));
    window.onClientLine(load("1", "s1", "session/prompt"));
    window.onClientLine(load(2, "s2", "session/prompt"));
    expect(window.openPrompt("s1")).toBe('"1"');
    window.onAgentFrame({ jsonrpc: "2.0", id: 1, result: {} });
    expect(window.openPrompt("s1")).toBe('"1"');
    window.onAgentFrame({ jsonrpc: "2.0", id: "1", error: { code: -32603, message: "limit" } });
    expect(window.openPrompt("s1")).toBeNull();
    expect(window.openPrompt("s2")).toBe("2");
  });

  it("counts a prompt as over once its accounting is followed by 20 seconds of silence, as core does", () => {
    let clock = 0;
    const window = new LoadWindow(() => clock);
    const update = (body: Record<string, unknown>) => window.onAgentFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: body } });
    const text = () => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } });
    const accounting = () => update({ sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: 1, currency: "USD" } });
    window.onClientLine(load(1, "s1", "session/prompt"));
    // Silence with no accounting, or too little of it after one, ends nothing.
    text();
    clock += 60_000;
    accounting();
    clock += 19_999;
    text();
    clock += 60_000;
    text();
    expect(window.openPrompt("s1")).toBe("1");
    accounting();
    clock += 20_000;
    text();
    expect(window.openPrompt("s1")).toBeNull();
    text();
    expect(window.openPrompt("s1")).toBeNull();
    window.onClientLine(load(2, "s1", "session/prompt"));
    expect(window.openPrompt("s1")).toBe("2");
  });

  it("ignores other methods, mentions of session/load, and malformed lines", () => {
    const window = new LoadWindow();
    for (const line of [
      load(1, "s1", "session/prompt"),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: 'run "session/load"' }] } }),
      load(null, "s1"),
      load(3, 42),
      '{"method":"session/load"',
      "not json",
      "",
    ]) {
      window.onClientLine(line);
    }
    expect(window.isLoading("s1")).toBe(false);
  });
});

describe("sniffLines", () => {
  const collect = (chunks: Buffer[]) => {
    const lines: string[] = [];
    const push = sniffLines((l) => lines.push(l));
    chunks.forEach(push);
    return lines;
  };

  it("passes each complete line, also across chunk boundaries and with multibyte text", () => {
    const bytes = Buffer.from('{"a":"é"}\n{"b":2}\n{"c"', "utf8");
    // Split inside the two bytes of the é.
    const cut = bytes.indexOf(0xc3) + 1;
    expect(collect([bytes.subarray(0, cut), bytes.subarray(cut, cut + 4), bytes.subarray(cut + 4)])).toEqual(['{"a":"é"}', '{"b":2}']);
    expect(collect([Buffer.from('{"c"'), Buffer.from(":3}\n")])).toEqual(['{"c":3}']);
  });

  it("reads a line of any size", () => {
    const huge = Buffer.alloc(2 * 1024 * 1024, 0x61);
    expect(collect([huge.subarray(0, 1024 * 1024), huge.subarray(1024 * 1024), Buffer.from("\nnext\n")])).toEqual([huge.toString(), "next"]);
  });

  it("tells a large prompt from a large steering message", () => {
    const window = new LoadWindow();
    const push = sniffLines((l) => window.onClientLine(l));
    const large = (id: number, method: string) => push(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params: { prompt: [{ type: "image", data: "a".repeat(1_100_000) }], sessionId: "s1" } }) + "\n"));
    large(1, "_session/steering");
    expect(window.openPrompt("s1")).toBeNull();
    large(2, "session/prompt");
    expect(window.openPrompt("s1")).toBe("2");
    window.onAgentFrame({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
    expect(window.openPrompt("s1")).toBeNull();
  });

  it("finds a session/load fed in small pieces and with the window state", () => {
    const window = new LoadWindow();
    const push = sniffLines((l) => window.onClientLine(l));
    const bytes = Buffer.from(load(5, "s9") + "\n");
    for (let i = 0; i < bytes.length; i += 7) {
      push(bytes.subarray(i, i + 7));
    }
    expect(window.isLoading("s9")).toBe(true);
  });
});
