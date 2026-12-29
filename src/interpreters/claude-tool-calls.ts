// Claude's tool-call `_meta` as `_meta.aoe` primitives, ported from core's
// `src/acp/acp_client/{update_events,tool_output}.rs`:
//
//   tool_call, claudeCode.parentToolUseId     -> parent_tool_call
//   tool_call, claudeCode.toolName memory_recall -> memory_recall
//   tool_call, ExitPlanMode with rawInput.plan -> plan_proposal
//   tool_call, titled Skill or Workflow        -> tool_presentation (label only, no role)
//   tool_call_update, toolResponse create/update -> a standard `diff` content block
//   tool_call_update, a heartbeat id             -> ephemeral
//
// The primitives are annotated onto the adapter's own frame, so there is no second
// `tool_call`. The diff rides on a separate `tool_call_update` whose only change is the
// `content`, with an empty `aoe`. A `<id>-heartbeat-<N>` update is annotated `ephemeral`
// (core filters these ids itself too).
// Without AOE_CLAUDE_INTERPRETERS only parent_tool_call, memory_recall and ephemeral are sent.
// Staying in core: compaction text (the adapter sends a typed update). The AskUserQuestion and
// ExitPlanMode requests are in claude-requests.ts; core 1.31.0 still reads the approval plan
// from `rawInput.plan`.

import { isObject } from "../proxy-sdk/envelope.js";
import type { Annotation, AoePrimitives, Emission, Frame, Interpreter } from "../proxy-sdk/index.js";
import type { LoadWindow } from "./load-window.js";

/** Per side, as core's `MAX_DIFF_TEXT_BYTES`. */
const MAX_DIFF_TEXT_BYTES = 16 * 1024;

/** Tools whose content is remembered, bounded. */
const HELD_TOOLS = 512;

/**
 * Heartbeat ids. Core checks only that the suffix after the last `-heartbeat-` is digits;
 * requiring a non-empty tool id before it is this plugin's own rule.
 */
const HEARTBEAT_ID = /^.+-heartbeat-\d+$/s;

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

/** Core's `cap_diff_text`: cut on a UTF-8 character boundary and mark the cut. */
function capDiffText(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= MAX_DIFF_TEXT_BYTES) {
    return value;
  }
  let end = MAX_DIFF_TEXT_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end--;
  }
  return `${bytes.subarray(0, end).toString("utf8")}\n\u2026[truncated]`;
}

/** The text blocks of a tool call's `content`, joined by newlines, as core's `extract_tool_content_text`. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isObject(block) && block.type === "content" && isObject(block.content) && block.content.type === "text" && typeof block.content.text === "string") {
      parts.push(block.content.text);
    }
  }
  return parts.join("\n");
}

function memoryRecall(claude: Record<string, unknown>, update: Record<string, unknown>): AoePrimitives["memory_recall"] {
  const response = isObject(claude.toolResponse) ? claude.toolResponse : null;
  const mode = typeof response?.mode === "string" ? response.mode : "recall";
  const paths = Array.isArray(update.locations)
    ? update.locations.flatMap((loc) => (isObject(loc) && typeof loc.path === "string" ? [loc.path] : []))
    : [];
  const synthesized = mode === "synthesize" ? contentText(update.content) : "";
  return { mode, ...(paths.length > 0 && { paths }), ...(synthesized !== "" && { synthesized_text: synthesized }) };
}

function toolCallPrimitives(update: Record<string, unknown>, claude: Record<string, unknown> | null, all: boolean): AoePrimitives {
  const aoe: AoePrimitives = {};
  const parent = claude?.parentToolUseId;
  if (typeof parent === "string" && parent !== "") {
    aoe.parent_tool_call = parent;
  }
  if (claude?.toolName === "memory_recall") {
    aoe.memory_recall = memoryRecall(claude, update);
  }
  if (!all) {
    return aoe;
  }
  const title = text(update.title);
  const raw = update.rawInput;
  if ((title === "ExitPlanMode" || claude?.toolName === "ExitPlanMode") && isObject(raw) && typeof raw.plan === "string" && raw.plan !== "") {
    aoe.plan_proposal = { markdown: raw.plan };
  }
  // no `role` is set: TodoWrite has nothing but a role to say, so it gets no presentation.
  const lowered = title?.toLowerCase();
  if (title && (lowered === "skill" || lowered === "claude-skill" || lowered === "workflow")) {
    aoe.tool_presentation = { label: title };
  }
  return aoe;
}

/** A diff for a Write: only when the frame has none of its own, as core's `write_diff_from_meta` fallback. */
function writeDiff(retained: unknown[], claude: Record<string, unknown> | null): Record<string, unknown>[] | null {
  const response = claude && isObject(claude.toolResponse) ? claude.toolResponse : null;
  if (!response || (response.type !== "create" && response.type !== "update")) {
    return null;
  }
  const { filePath, content, oldContent } = response;
  if (typeof filePath !== "string" || typeof content !== "string") {
    return null;
  }
  if (retained.some((block) => isObject(block) && block.type === "diff")) {
    return null;
  }
  // ACP `content` on an update replaces the old array: keep the adapter's own blocks and add the diff.
  return [...(retained as Record<string, unknown>[]), { type: "diff", path: filePath, newText: capDiffText(content), ...(typeof oldContent === "string" && { oldText: capDiffText(oldContent) }) }];
}

/**
 * Pure and sync. While `loadWindow` says a session is loading, its frames are a
 * replay of old tool calls and emit nothing (core drops them too). With `all` false, it
 * leaves plans, presentations and Write diffs to core.
 */
export function createClaudeToolCalls(loadWindow?: LoadWindow, all = true): Interpreter {
  // The content each tool holds so far: an update without `content` leaves it unchanged, and ours replaces it.
  const held = new Map<string, unknown[]>();
  return (frame: Frame): Array<Emission | Annotation> => {
    const { value } = frame;
    loadWindow?.onAgentFrame(value);
    if (value.method !== "session/update" || !isObject(value.params)) {
      return [];
    }
    const sessionId = text(value.params.sessionId);
    const update = value.params.update;
    if (!sessionId || !isObject(update) || loadWindow?.isLoading(sessionId)) {
      return [];
    }
    const toolCallId = text(update.toolCallId);
    if (!toolCallId) {
      return [];
    }
    // Before `held`: a heartbeat is not a tool, so it must not add or evict an entry.
    if (update.sessionUpdate === "tool_call_update" && HEARTBEAT_ID.test(toolCallId)) {
      return [{ annotate: { ephemeral: true } }];
    }
    const key = `${sessionId}:${toolCallId}`;
    if (all && Array.isArray(update.content)) {
      held.delete(key);
      held.set(key, update.content);
      if (held.size > HELD_TOOLS) {
        held.delete(held.keys().next().value as string);
      }
    }
    const meta = isObject(update._meta) ? update._meta : null;
    const claude = meta && isObject(meta.claudeCode) ? meta.claudeCode : null;

    if (update.sessionUpdate === "tool_call") {
      const aoe = toolCallPrimitives(update, claude, all);
      return Object.keys(aoe).length > 0 ? [{ annotate: aoe }] : [];
    }
    if (all && update.sessionUpdate === "tool_call_update") {
      const content = writeDiff(held.get(key) ?? [], claude);
      return content ? [{ sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, content }, aoe: {} }] : [];
    }
    return [];
  };
}
