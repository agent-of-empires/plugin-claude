// Ends a background task when Claude's session transcript records its
// `<task-notification>`. Ported from core's `src/acp/task_transcript.rs`.
//
// claude-agent-acp reports a task's start in the tool result
// (`toolResponse.backgroundTaskId`) but not its end, so the end comes from the
// transcript Claude Code writes itself: a `<task-notification>` naming the task
// id and the launching tool call id with a terminal `<status>`.

import type { TaskOutcome } from "../proxy-sdk/index.js";
import { isObject } from "../proxy-sdk/envelope.js";
import { FileTail, LIVE_LOOKBACK_BYTES, Rejected } from "./file-tail.js";
import type { FileSource } from "./file-source.js";

export interface TaskEnd {
  status: TaskOutcome;
  exitCode?: number;
}

const TERMINAL: readonly string[] = ["completed", "failed", "stopped", "killed"];

/** The `N` of a trailing `exit code N` (optionally parenthesised) in a summary. Quoted command text earlier in it is ignored. */
export function summaryExitCode(summary: string): number | undefined {
  let tail = summary.trimEnd();
  tail = tail.endsWith(")") ? tail.slice(0, -1) : tail;
  const at = tail.lastIndexOf("exit code ");
  if (at < 0) {
    return undefined;
  }
  const code = tail.slice(at + "exit code ".length);
  const digits = code.startsWith("-") ? code.slice(1) : code;
  if (!/^[0-9]+$/.test(digits)) {
    return undefined;
  }
  const n = Number(code);
  return Number.isSafeInteger(n) && n >= -(2 ** 31) && n < 2 ** 31 ? n : undefined;
}

/** The text of a `<task-notification>` for this exact launch, with its terminal status. Identity and status come from the header only, never the `<result>` or `<summary>`. */
function matchNotification(text: string, taskId: string, toolCallId: string): TaskEnd | null {
  const open = text.trimStart();
  if (!open.startsWith("<task-notification>")) {
    return null;
  }
  let body = open.slice("<task-notification>".length);
  const close = body.indexOf("</task-notification>");
  if (close < 0) {
    return null;
  }
  body = body.slice(0, close);
  const result = body.indexOf("<result>");
  body = result < 0 ? body : body.slice(0, result);
  let header = body;
  let summary = "";
  const summaryAt = body.indexOf("<summary>");
  if (summaryAt >= 0) {
    header = body.slice(0, summaryAt);
    const rest = body.slice(summaryAt + "<summary>".length);
    const end = rest.indexOf("</summary>");
    summary = end < 0 ? rest : rest.slice(0, end);
  }
  const field = (tag: string): string | null => {
    const start = header.indexOf(`<${tag}>`);
    if (start < 0) {
      return null;
    }
    const after = header.slice(start + tag.length + 2);
    const end = after.indexOf(`</${tag}>`);
    return end < 0 ? null : after.slice(0, end).trim();
  };
  if (field("task-id") !== taskId || field("tool-use-id") !== toolCallId) {
    return null;
  }
  const status = field("status");
  if (status === null || !TERMINAL.includes(status)) {
    return null;
  }
  return { status: status as TaskOutcome, exitCode: summaryExitCode(summary) };
}

/**
 * Whether `line` is the harness-written record of `taskId` ending: the queued
 * notification or the user message delivering it. The transcript also holds
 * content the task id can leak into (a tool result that read another
 * transcript, model text, API dumps), so a substring match is not enough.
 */
export function terminalNotification(line: string, taskId: string, toolCallId: string): TaskEnd | null {
  if (!line.includes(taskId)) {
    return null;
  }
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(entry)) {
    return null;
  }
  let content: unknown;
  if (entry.type === "queue-operation" && entry.operation === "enqueue") {
    content = entry.content;
  } else if (entry.type === "user") {
    content = isObject(entry.message) ? entry.message.content : undefined;
  }
  if (typeof content === "string") {
    return matchNotification(content, taskId, toolCallId);
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (isObject(part) && part.type === "text" && typeof part.text === "string") {
        const end = matchNotification(part.text, taskId, toolCallId);
        if (end) {
          return end;
        }
      }
    }
  }
  return null;
}

/**
 * Whether `line` is the result of a foreground subagent that finished after `since`, which kills its shells
 * without a notification. An older result is from a run before the subagent was resumed.
 */
export function foregroundAgentFinished(line: string, agentId: string, since: number): boolean {
  if (!line.includes(agentId) || !line.includes('"toolUseResult"')) {
    return false;
  }
  try {
    const entry: unknown = JSON.parse(line);
    if (!isObject(entry) || entry.type !== "user" || typeof entry.timestamp !== "string" || !(Date.parse(entry.timestamp) >= since)) {
      return false;
    }
    const result = entry.toolUseResult;
    return isObject(result) && result.agentId === agentId && result.status === "completed";
  } catch {
    return false;
  }
}

/** A session id is a file name, so a path-like one is refused. */
export function validSessionId(sessionId: string): boolean {
  return sessionId !== "" && sessionId !== ".." && !/[/\\]/.test(sessionId);
}

/** `<store>/projects/<encoded-cwd>/<session>.jsonl`, found by scanning `projects/` as the adapter does. */
export async function findSessionTranscript(files: FileSource, store: string, sessionId: string): Promise<string | null> {
  return validSessionId(sessionId) ? files.find(`${store}/projects`, `${sessionId}.jsonl`) : null;
}

export interface TaskFollow {
  files: FileSource;
  /** The ACP session id, which is the name of Claude's transcript. */
  sessionId: string;
  /** The session that launched the task: for a subagent's, its agent id. */
  agentId: string;
  taskId: string;
  toolCallId: string;
  /** A foreground result of the subagent from before this belongs to an earlier run. Now when unset. */
  runStartedAt?: number;
  onEnd(end: TaskEnd): void;
  /** Tracking was given up: the transcript cannot be found, so the end will never be seen. */
  onGone(): void;
}

/**
 * Follows the transcript from the last 256 KiB (core's live start), where a
 * task's end is written soon after its launch. Stops at the first terminal
 * notification. As in core, a task start implies the session already ran a tool,
 * so a transcript that cannot be found is not trackable: `onGone` is called
 * once and the tail stops. A lookup that fails (as opposed to finding nothing)
 * is retried and never ends the task.
 */
export function followTask(opts: TaskFollow): FileTail {
  const since = opts.runStartedAt ?? Date.now();
  const tail = new FileTail({
    files: opts.files,
    lookback: LIVE_LOOKBACK_BYTES,
    resolve: async () => {
      // A failed lookup rejects: the tail tries again, and the task is not ended.
      const path = await findSessionTranscript(opts.files, await opts.files.storeRoot(), opts.sessionId);
      if (path === null) {
        opts.onGone();
        throw new Rejected("transcript not found");
      }
      return path;
    },
    onLine: (line) => {
      const text = line.toString("utf8");
      const end = terminalNotification(text, opts.taskId, opts.toolCallId) ?? (foregroundAgentFinished(text, opts.agentId, since) ? { status: "stopped" as const } : null);
      if (end) {
        opts.onEnd(end);
      }
      return end !== null;
    },
  });
  tail.start();
  return tail;
}
