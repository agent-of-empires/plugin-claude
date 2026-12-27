// Fixtures from core's agent_profiles.rs, tool_output.rs and plan.rs tests. Verbatim JSON where core has it, derived shapes are marked.
import { beforeEach, describe, expect, it } from "vitest";
import { createClaudeToolCalls } from "../../src/interpreters/claude-tool-calls";
import { LoadWindow } from "../../src/interpreters/load-window";
import type { Annotation, Emission, Frame } from "../../src/proxy-sdk/index";
import { emissionsOf, expectValid } from "./fakes";

const SESSION = "sess-1";

const frame = (update: Record<string, unknown>, sessionId = SESSION): Frame => {
  const value = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update } };
  return { value, raw: Buffer.from(JSON.stringify(value)) };
};
const toolCall = (fields: Record<string, unknown>, sessionId = SESSION) => frame({ sessionUpdate: "tool_call", toolCallId: "tc-1", ...fields }, sessionId);
const toolUpdate = (fields: Record<string, unknown>) => frame({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", ...fields });

describe("claude tool-call interpreter", () => {
  // Fresh per test: the interpreter remembers each tool's content, and every test uses the id tc-1.
  let interpret = createClaudeToolCalls();
  beforeEach(() => {
    interpret = createClaudeToolCalls();
  });
  const only = (f: Frame): Emission => {
    const out = emissionsOf(interpret(f));
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe(SESSION);
    return out[0];
  };
  /** The one annotation of a frame, checked against the schema. */
  const annotated = (f: Frame): Annotation["annotate"] => {
    const out = interpret(f);
    expect(out).toEqual([{ annotate: expect.any(Object) }]);
    expectValid(out[0]);
    return (out[0] as Annotation).annotate;
  };

  describe("parentToolUseId (core: parent_tool_use_id_reads_only_a_profiles_own_namespace)", () => {
    it("annotates parent_tool_call and nothing else", () => {
      // Meta verbatim from core; the frame around it is derived.
      const fields = { title: "Read", kind: "read", status: "pending", rawInput: { file_path: "/a" }, content: [], locations: [{ path: "/a" }], _meta: { claudeCode: { parentToolUseId: "tc-parent-7" } } };
      expect(annotated(toolCall(fields))).toEqual({ parent_tool_call: "tc-parent-7" });
    });

    it("emits nothing for another namespace, a non-string id, an empty id, or no meta", () => {
      expect(interpret(toolCall({ title: "Read", _meta: { other: { parentToolUseId: "tc-parent-7" } } }))).toEqual([]);
      expect(interpret(toolCall({ title: "Read", _meta: { claudeCode: { parentToolUseId: 42 } } }))).toEqual([]);
      expect(interpret(toolCall({ title: "Read", _meta: { claudeCode: { parentToolUseId: "" } } }))).toEqual([]);
      expect(interpret(toolCall({ title: "Read" }))).toEqual([]);
    });
  });

  describe("memory_recall (core: extract_memory_recall, shapes derived)", () => {
    const meta = (toolResponse?: unknown) => ({ claudeCode: { toolName: "memory_recall", ...(toolResponse !== undefined && { toolResponse }) } });
    const path = "/home/u/.claude/projects/p/memory/a.md";

    it("recall: the mode defaults to recall and the paths come from the locations", () => {
      const aoe = annotated(toolCall({ title: "memory_recall", kind: "read", locations: [{ path }], _meta: meta({ mode: "recall" }) }));
      expect(aoe.memory_recall).toEqual({ mode: "recall", paths: [path] });
      expect(annotated(toolCall({ title: "memory_recall", _meta: meta() })).memory_recall).toEqual({ mode: "recall" });
    });

    it("synthesize: the text of the content blocks is joined", () => {
      const content = [
        { type: "content", content: { type: "text", text: "one" } },
        { type: "content", content: { type: "image", data: "x", mimeType: "image/png" } },
        { type: "content", content: { type: "text", text: "two" } },
      ];
      const aoe = annotated(toolCall({ title: "memory_recall", content, _meta: meta({ mode: "synthesize" }) }));
      expect(aoe.memory_recall).toEqual({ mode: "synthesize", synthesized_text: "one\ntwo" });
    });

    it("omits the text unless the mode is synthesize and the text is not empty", () => {
      const content = [{ type: "content", content: { type: "text", text: "kept" } }];
      expect(annotated(toolCall({ title: "m", content, _meta: meta({ mode: "recall" }) })).memory_recall).toEqual({ mode: "recall" });
      expect(annotated(toolCall({ title: "m", content: [], _meta: meta({ mode: "synthesize" }) })).memory_recall).toEqual({ mode: "synthesize" });
    });

    it("emits nothing for another tool name", () => {
      expect(interpret(toolCall({ title: "m", _meta: { claudeCode: { toolName: "Read" } } }))).toEqual([]);
    });
  });

  describe("ExitPlanMode (core: plan_proposal on a tool call, shape derived)", () => {
    const plan = "# Plan\n- step one\n- step two";

    it("annotates plan_proposal from rawInput.plan, by title or by tool name", () => {
      expect(annotated(toolCall({ title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan } }))).toEqual({ plan_proposal: { markdown: plan } });
      const byName = annotated(toolCall({ title: "Ready to code?", rawInput: { plan }, _meta: { claudeCode: { toolName: "ExitPlanMode" } } }));
      expect(byName).toEqual({ plan_proposal: { markdown: plan } });
    });

    it("emits nothing without a non-empty string plan, or for another tool", () => {
      expect(interpret(toolCall({ title: "ExitPlanMode", rawInput: {} }))).toEqual([]);
      expect(interpret(toolCall({ title: "ExitPlanMode", rawInput: { plan: "" } }))).toEqual([]);
      expect(interpret(toolCall({ title: "ExitPlanMode", rawInput: { plan: 7 } }))).toEqual([]);
      expect(interpret(toolCall({ title: "ExitPlanMode" }))).toEqual([]);
      expect(interpret(toolCall({ title: "Ready to code?", rawInput: { plan } }))).toEqual([]);
    });
  });

  describe("special titles (core: special_titles, web only; no role)", () => {
    it("labels Skill, claude-skill and Workflow", () => {
      for (const title of ["Skill", "claude-skill", "Workflow"]) {
        expect(annotated(toolCall({ title, kind: "other" }))).toEqual({ tool_presentation: { label: title } });
      }
    });

    it("skips TodoWrite and ordinary titles", () => {
      expect(interpret(toolCall({ title: "TodoWrite" }))).toEqual([]);
      expect(interpret(toolCall({ title: "Bash" }))).toEqual([]);
    });
  });

  it("combines every primitive of a source frame in one annotation", () => {
    const plan = "# Plan";
    const aoe = annotated(toolCall({ title: "ExitPlanMode", rawInput: { plan }, _meta: { claudeCode: { toolName: "ExitPlanMode", parentToolUseId: "p-1" } } }));
    expect(aoe).toEqual({ parent_tool_call: "p-1", plan_proposal: { markdown: plan } });
  });

  describe("Write diff (core: extract_text_and_diffs_from_content, write_diff_from_meta)", () => {
    const diffOf = (toolResponse: unknown, extra: Record<string, unknown> = {}) => toolUpdate({ _meta: { claudeCode: { toolResponse } }, ...extra });

    it("create: a diff against an empty file", () => {
      const e = only(diffOf({ type: "create", filePath: "/repo/src/new.rs", content: "fn main() {}\n" }));
      expect(e.update).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", content: [{ type: "diff", path: "/repo/src/new.rs", newText: "fn main() {}\n" }] });
      expect(e.aoe).toEqual({});
      expectValid(e);
    });

    it("update: carries the old text", () => {
      const e = only(diffOf({ type: "update", filePath: "/repo/src/existing.rs", content: "new body", oldContent: "old body" }));
      expect(e.update.content).toEqual([{ type: "diff", path: "/repo/src/existing.rs", newText: "new body", oldText: "old body" }]);
    });

    it("caps each side at 16 KiB on a character boundary, with the marker", () => {
      // 3-byte characters: 16384 is not a multiple of 3, so the cut backs off to 16383.
      const big = "\u20ac".repeat(6000);
      const e = only(diffOf({ type: "update", filePath: "/f", content: big, oldContent: "a".repeat(16384) }));
      const [block] = e.update.content as Array<{ newText: string; oldText: string }>;
      expect(block.newText).toBe(`${"\u20ac".repeat(5461)}\n\u2026[truncated]`);
      expect(block.oldText).toBe("a".repeat(16384));
      const e2 = only(diffOf({ type: "create", filePath: "/f", content: "a".repeat(16385) }));
      expect((e2.update.content as Array<{ newText: string }>)[0].newText).toBe(`${"a".repeat(16384)}\n\u2026[truncated]`);
    });

    it("keeps the adapter's own content blocks and appends the diff", () => {
      const text = { type: "content", content: { type: "text", text: "wrote it" } };
      const e = only(diffOf({ type: "create", filePath: "/f", content: "x" }, { content: [text] }));
      expect(e.update.content).toEqual([text, { type: "diff", path: "/f", newText: "x" }]);
    });

    it("keeps content an earlier frame supplied when the Write update omits it", () => {
      const fresh = createClaudeToolCalls();
      const text = { type: "content", content: { type: "text", text: "wrote it" } };
      fresh(toolCall({ title: "Write", content: [text] }));
      const out = emissionsOf(fresh(diffOf({ type: "create", filePath: "/f", content: "x" })));
      expect(out).toHaveLength(1);
      expect(out[0].update.content).toEqual([text, { type: "diff", path: "/f", newText: "x" }]);
    });

    it("emits nothing when an earlier frame already supplied a diff", () => {
      const fresh = createClaudeToolCalls();
      fresh(toolUpdate({ content: [{ type: "diff", path: "/f", newText: "x" }] }));
      expect(fresh(diffOf({ type: "create", filePath: "/f", content: "x" }))).toEqual([]);
    });

    it("emits nothing when the frame has a diff block already", () => {
      const content = [{ type: "diff", path: "/f", newText: "x" }];
      expect(interpret(diffOf({ type: "create", filePath: "/f", content: "x" }, { content }))).toEqual([]);
    });

    it("leaves async_launched and other shapes alone", () => {
      expect(interpret(diffOf({ status: "async_launched" }))).toEqual([]);
      expect(interpret(diffOf({ type: "read", filePath: "/f", content: "x" }))).toEqual([]);
      expect(interpret(diffOf({ type: "create", content: "x" }))).toEqual([]);
      expect(interpret(diffOf({ type: "create", filePath: "/f", content: 7 }))).toEqual([]);
      expect(interpret(toolUpdate({}))).toEqual([]);
    });

    it("never puts a tool_call primitive on a tool_call_update", () => {
      const e = only(toolUpdate({ _meta: { claudeCode: { toolName: "memory_recall", parentToolUseId: "p-1", toolResponse: { type: "create", filePath: "/f", content: "x" } }, aoe: {} }, rawInput: { plan: "# P" }, title: "ExitPlanMode" }));
      expect(e.aoe).toEqual({});
      expect(interpret(toolUpdate({ title: "ExitPlanMode", rawInput: { plan: "# P" }, _meta: { claudeCode: { toolName: "memory_recall", parentToolUseId: "p-1" } } }))).toEqual([]);
    });

    it("the same Write meta on the initial tool call emits no diff", () => {
      expect(interpret(toolCall({ _meta: { claudeCode: { toolResponse: { type: "create", filePath: "/f", content: "x" } } } }))).toEqual([]);
    });
  });

  describe("heartbeat ids (core filters `<id>-heartbeat-<N>`)", () => {
    const beat = (toolCallId: string, extra: Record<string, unknown> = {}) => toolUpdate({ toolCallId, ...extra });

    it("annotates an update with such an id as ephemeral", () => {
      for (const id of ["tc-1-heartbeat-0", "tc-1-heartbeat-42", "a-heartbeat-b-heartbeat-7"]) {
        expect(annotated(beat(id)), id).toEqual({ ephemeral: true });
      }
    });

    it("needs a non-empty prefix and a digits-only, non-empty suffix", () => {
      for (const id of ["-heartbeat-1", "tc-1-heartbeat-", "tc-1-heartbeat-1a", "tc-1-heartbeat--1", "tc-1-heartbeat-1\n", "tc-1-heartbeat"]) {
        expect(interpret(beat(id)), id).toEqual([]);
      }
    });

    it("leaves a tool_call with such an id alone", () => {
      expect(interpret(toolCall({ toolCallId: "tc-1-heartbeat-1", title: "Read" }))).toEqual([]);
    });

    it("does not evict the content held for a tool", () => {
      const text = { type: "content", content: { type: "text", text: "wrote it" } };
      interpret(toolCall({ title: "Write", content: [text] }));
      // More than the interpreter remembers.
      for (let i = 0; i < 600; i += 1) {
        interpret(beat(`tc-1-heartbeat-${i}`, { content: [] }));
      }
      const e = only(toolUpdate({ _meta: { claudeCode: { toolResponse: { type: "create", filePath: "/f", content: "x" } } } }));
      expect(e.update.content).toEqual([text, { type: "diff", path: "/f", newText: "x" }]);
    });
  });

  describe("frames it must ignore", () => {
    it("annotates passive tool calls and leaves updates alone while the session is loading", () => {
      const loadWindow = new LoadWindow();
      const loading = createClaudeToolCalls(loadWindow);
      loadWindow.onClientLine(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "session/load", params: { sessionId: SESSION } }));
      const replay = toolCall({ title: "Read", content: [{ type: "content", content: { type: "text", text: "old replay" } }], _meta: { claudeCode: { parentToolUseId: "p" } } });
      expect(loading(replay)).toEqual([{ annotate: { parent_tool_call: "p" } }]);
      expect(loading(toolCall({ title: "memory_recall", _meta: { claudeCode: { toolName: "memory_recall" } } }))).toEqual([{ annotate: { memory_recall: { mode: "recall" } } }]);
      expect(loading(toolUpdate({ _meta: { claudeCode: { toolResponse: { type: "create", filePath: "/notes.md", content: "saved" } } } }))).toEqual([]);
      expect(loading(toolUpdate({ toolCallId: "tc-1-heartbeat-1" }))).toEqual([]);
      expect(loading(toolCall({ title: "Read", _meta: { claudeCode: { parentToolUseId: "p" } } }, "other"))).toHaveLength(1);
      loading({ value: { jsonrpc: "2.0", id: 5, result: {} }, raw: Buffer.from("{}") });
      const diff = toolUpdate({ _meta: { claudeCode: { toolResponse: { type: "create", filePath: "/notes.md", content: "live" } } } });
      expect(emissionsOf(loading(diff))[0].update.content).toEqual([{ type: "diff", path: "/notes.md", newText: "live" }]);
      expect(loading(replay)).toHaveLength(1);
    });

    it("emits nothing for other methods, other updates, or a missing id", () => {
      const meta = { claudeCode: { parentToolUseId: "p" } };
      const value = { jsonrpc: "2.0", method: "session/request_permission", params: { sessionId: SESSION, update: { sessionUpdate: "tool_call", toolCallId: "t", _meta: meta } } };
      expect(interpret({ value, raw: Buffer.from("{}") })).toEqual([]);
      expect(interpret(frame({ sessionUpdate: "agent_message_chunk", toolCallId: "t", _meta: meta }))).toEqual([]);
      expect(interpret(frame({ sessionUpdate: "tool_call", _meta: meta }))).toEqual([]);
    });
  });
});
