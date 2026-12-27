import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PromptFailure } from "../../src/proxy-sdk/index";
import { start, tempDir } from "./harness";

const prompt = (id: unknown, sessionId = "s1") => JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: [] } }) + "\n";

function run(adapterLines: string[], clientLines: string[], terminated = true) {
  const file = join(tempDir(), "out.ndjson");
  writeFileSync(file, adapterLines.join("\n") + (terminated ? "\n" : ""));
  const seen: PromptFailure[] = [];
  const h = start(["emit", file, "0"], {
    promptErrorInterpreters: [
      (failure) => {
        seen.push(failure);
        return [{ sessionId: failure.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } }, aoe: { ephemeral: true, turn_error: { kind: "other" } } }];
      },
    ],
  });
  for (const line of clientLines) {
    h.input.write(line);
  }
  h.input.end();
  return { h, seen };
}

describe("prompt error interpreters", () => {
  it("queue their frames ahead of a session/prompt error response", async () => {
    const update = '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"}}}}';
    const error = '{"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"Internal error","data":{"errorKind":"rate_limit"}}}';
    const { h, seen } = run([update, error], [prompt(3)]);
    expect(await h.done).toBe(0);
    const out = h.lines();
    expect(out).toHaveLength(3);
    expect(out[0]).toBe(update);
    expect(JSON.parse(out[1]).params.update._meta.aoe).toMatchObject({ turn_error: { kind: "other" }, after_adapter_sequence: 1 });
    expect(out[2]).toBe(error);
    expect(seen).toEqual([{ sessionId: "s1", requestId: 3, error: { code: -32603, message: "Internal error", data: { errorKind: "rate_limit" } } }]);
  });

  it("run for an error response that is the adapter's unterminated last line", async () => {
    const error = '{"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"Internal error"}}';
    const { h, seen } = run([error], [prompt(3)], false);
    expect(await h.done).toBe(0);
    const out = h.lines();
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]).params.update._meta.aoe).toMatchObject({ turn_error: { kind: "other" } });
    expect(out[1]).toBe(error);
    expect(seen).toEqual([{ sessionId: "s1", requestId: 3, error: { code: -32603, message: "Internal error" } }]);
  });

  it("run for a prompt the client sends as an unterminated last line", async () => {
    const error = '{"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"Internal error"}}';
    const { h, seen } = run([error], [prompt(3).slice(0, -1)]);
    expect(await h.done).toBe(0);
    const out = h.lines();
    expect(out).toHaveLength(2);
    expect(JSON.parse(out[0]).params.update._meta.aoe).toMatchObject({ turn_error: { kind: "other" } });
    expect(out[1]).toBe(error);
    expect(seen).toEqual([{ sessionId: "s1", requestId: 3, error: { code: -32603, message: "Internal error" } }]);
  });

  it("do not run for a result, another request's error, or an id type mismatch", async () => {
    const lines = [
      '{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}',
      '{"jsonrpc":"2.0","id":2,"error":{"code":-1,"message":"no"}}',
      '{"jsonrpc":"2.0","id":"4","error":{"code":-1,"message":"no"}}',
    ];
    const other = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/set_mode", params: { sessionId: "s1" } }) + "\n";
    const { h, seen } = run(lines, [prompt(1), other, prompt(4)]);
    expect(await h.done).toBe(0);
    expect(h.lines()).toEqual(lines);
    expect(seen).toEqual([]);
  });
});
