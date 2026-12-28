import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rewriteClaudeRequest } from "../../src/interpreters/claude-requests";
import { start, tempDir } from "../proxy-sdk/harness";
import { envelope } from "../proxy-sdk/schema";

async function relay(lines: string[], terminated = true): Promise<string[]> {
  const file = join(tempDir(), "out.ndjson");
  writeFileSync(file, lines.join("\n") + (terminated ? "\n" : ""));
  const h = start(["emit", file, "0"], { rewriteRequest: rewriteClaudeRequest });
  h.input.end();
  expect(await h.done).toBe(0);
  return h.lines();
}

const request = (id: unknown, method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const option = (value: string, preview?: string) => ({
  const: value,
  title: value,
  description: "d",
  ...(preview === undefined ? {} : { _meta: { "_claude/askUserQuestionOption": { preview } } }),
});
const question = (options: unknown[]) => ({ mode: "form", sessionId: "s1", requestedSchema: { type: "object", properties: { question_0: { type: "string", oneOf: options } } } });
const exitPlan = (rawInput: unknown, name = "ExitPlanMode") => ({ sessionId: "s1", toolCall: { toolCallId: "t", name, rawInput }, options: [] });

/** Asserts core can read the envelope (it ignores a bad one without a word) and returns it. */
function checked(aoe: Record<string, unknown>): Record<string, unknown> {
  expect(envelope(aoe), JSON.stringify(envelope.errors)).toBe(true);
  return aoe;
}

describe("claude request rewrite", () => {
  it("adds an option_preview to each previewed option of single and multi selects", async () => {
    const properties = {
      question_0: { type: "string", oneOf: [option("A - x", "**a**"), option("B")] },
      question_1: { type: "array", items: { anyOf: [option("C", "c")] } },
      question_0_custom: { type: "string" },
    };
    const [out] = await relay([request(7, "elicitation/create", { sessionId: "s1", requestedSchema: { type: "object", properties } })]);
    const sent = JSON.parse(out);
    expect(sent.id).toBe(7);
    const [a, b] = sent.params.requestedSchema.properties.question_0.oneOf;
    const [c] = sent.params.requestedSchema.properties.question_1.items.anyOf;
    expect(checked(a._meta.aoe).option_preview).toEqual({ option_id: "A - x", markdown: "**a**" });
    expect(checked(c._meta.aoe).option_preview).toEqual({ option_id: "C", markdown: "c" });
    expect(a._meta.aoe.key).not.toBe(c._meta.aoe.key);
    expect(a).toMatchObject({ title: "A - x", description: "d", _meta: { "_claude/askUserQuestionOption": { preview: "**a**" } } });
    expect(b).toEqual(option("B"));
  });

  it("adds a plan_proposal to an ExitPlanMode permission request, also as the unterminated last line", async () => {
    const [out] = await relay([request("p-1", "session/request_permission", exitPlan({ plan: "- step" }))], false);
    const sent = JSON.parse(out);
    expect(sent.id).toBe("p-1");
    expect(checked(sent.params._meta.aoe).plan_proposal).toEqual({ markdown: "- step" });
  });

  it.each([
    ["_meta.claudeCode.toolName", { _meta: { claudeCode: { toolName: "ExitPlanMode" } }, title: "Approve Plan" }],
    ["title", { title: "ExitPlanMode" }],
  ])("recognizes ExitPlanMode by %s", async (_name, identity) => {
    const params = { sessionId: "s1", toolCall: { toolCallId: "t", ...identity, rawInput: { plan: "p" } }, options: [] };
    const [out] = await relay([request(1, "session/request_permission", params)]);
    expect(checked(JSON.parse(out).params._meta.aoe).plan_proposal).toEqual({ markdown: "p" });
  });

  it("forwards everything else byte for byte", async () => {
    const plan = request(0, "session/request_permission", exitPlan({ plan: "p" }));
    const lines = [
      request(1, "session/request_permission", exitPlan({ plan: " " })),
      request(2, "session/request_permission", exitPlan({ plan: "p" }, "Bash")),
      request(3, "elicitation/create", question([option("A")])),
      request(undefined, "session/request_permission", exitPlan({ plan: "p" })),
      // Each of these would be annotated, but JSON.parse cannot give the number back.
      plan.replace('"id":0', '"id":9007199254740993'),
      plan.replace('"options":[]', '"options":[],"big":9007199254740993'),
      plan.replace('"options":[]', '"options":[],"precise":0.1000000000000000000001'),
    ];
    expect(await relay(lines)).toEqual(lines);
  });
});
