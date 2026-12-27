// Claude's tool-call `_meta` as `_meta.aoe` primitives, ported from core's
// `src/acp/acp_client/{update_events,tool_output}.rs`:
//
//   tool_call, claudeCode.parentToolUseId     -> parent_tool_call
//   tool_call, claudeCode.toolName memory_recall -> memory_recall
//   tool_call, ExitPlanMode with rawInput.plan -> plan_proposal
//   tool_call, titled Skill or Workflow        -> tool_presentation (label only, no role)
//   tool_call_update, toolResponse create/update -> a standard `diff` content block
//
// The three primitives core reads on a `tool_call` body only are emitted as ONE
// `tool_call` per source frame. Core maps that body like an adapter frame and a
// second `tool_call` with the same id replaces the in-flight tool, so the body copies
// every field core maps from the adapter's update (not its `_meta`). The diff rides on a
// `tool_call_update` whose only change is the `content`, with an empty `aoe`.
// Staying in core: heartbeat (#67) and compaction text (the adapter sends a typed
// update). The AskUserQuestion and ExitPlanMode requests are in claude-requests.ts;
// core 1.31.0 still reads the approval plan from `rawInput.plan`.

import { isObject } from "../proxy-sdk/envelope.js";
import type { AoePrimitives, Emission, Frame, Interpreter } from "../proxy-sdk/index.js";
import type { LoadWindow } from "./load-window.js";

/** Per side, as core's `MAX_DIFF_TEXT_BYTES`. */
const MAX_DIFF_TEXT_BYTES = 16 * 1024;

/** The `tool_call` fields core maps, copied so the emission changes nothing about the tool. */
const BODY_KEYS = ["sessionUpdate", "toolCallId", "title", "kind", "status", "rawInput", "content", "locations", "rawOutput"] as const;

/** Tools whose content is remembered, bounded. */
const HELD_TOOLS = 512;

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

function toolCallPrimitives(update: Record<string, unknown>, claude: Record<string, unknown> | null): AoePrimitives {
  const aoe: AoePrimitives = {};
  const parent = claude?.parentToolUseId;
  if (typeof parent === "string" && parent !== "") {
    aoe.parent_tool_call = parent;
  }
  if (claude?.toolName === "memory_recall") {
    aoe.memory_recall = memoryRecall(claude, update);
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
 * replay of old tool calls and emit nothing (core drops them too).
 */
export function createClaudeToolCalls(loadWindow?: LoadWindow): Interpreter {
  // The content each tool holds so far: an update without `content` leaves it unchanged, and ours replaces it.
  const held = new Map<string, unknown[]>();
  return (frame: Frame): Emission[] => {
    const { value } = frame;
    loadWindow?.onAgentFrame(value);
    // A frame with an id is a request, not a notification: the SDK does not count it, so nothing may anchor to it.
    if (value.id != null || value.method !== "session/update" || !isObject(value.params)) {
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
    const key = `${sessionId}:${toolCallId}`;
    if (Array.isArray(update.content)) {
      held.delete(key);
      held.set(key, update.content);
      if (held.size > HELD_TOOLS) {
        held.delete(held.keys().next().value as string);
      }
    }
    const meta = isObject(update._meta) ? update._meta : null;
    const claude = meta && isObject(meta.claudeCode) ? meta.claudeCode : null;

    if (update.sessionUpdate === "tool_call") {
      const aoe = toolCallPrimitives(update, claude);
      if (Object.keys(aoe).length === 0) {
        return [];
      }
      const body: Record<string, unknown> = {};
      for (const key of BODY_KEYS) {
        if (update[key] !== undefined) {
          body[key] = update[key];
        }
      }
      return [{ sessionId, update: body, aoe }];
    }
    if (update.sessionUpdate === "tool_call_update") {
      const content = writeDiff(held.get(key) ?? [], claude);
      return content ? [{ sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, content }, aoe: {} }] : [];
    }
    return [];
  };
}
