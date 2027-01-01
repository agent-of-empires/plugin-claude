// Claude's off-turn work as `_meta.aoe` lifecycle primitives, adapted from
// core's `src/acp/acp_client/raw_input.rs`:
//
//   Bash with toolResponse.backgroundTaskId     -> background_task started + monitor
//   Workflow with status "async_launched"       -> workflow_run started
//   TaskStop "Successfully stopped task ..."    -> the tracked task or Monitor (stopped) or workflow_run ended
//   ScheduleWakeup with rawInput.delaySeconds   -> wakeup + a lease
//   Monitor with rawInput.description/.command  -> monitor
//   Monitor with toolResponse.taskId            -> nothing yet: its end is followed
//
// Every emission rides on a `tool_call_update` of the same tool call with no other
// field: the lifecycle primitives are forbidden with `ephemeral: true`, so the
// frame reaches the reducer as an empty update. The ends of tasks come from the
// transcript, see `task-transcript.ts`. A background Bash that ends with a known
// status gets a second `ended`, under its tool call id, for its monitor. A
// Monitor gets only that one: on exit, TaskStop or its timeout.

import { isObject, LEASE_TTL_MAX_MS } from "../proxy-sdk/envelope.js";
import type { AoePrimitives, Emission, Frame, Interpreter, LeaseOp } from "../proxy-sdk/index.js";
import type { LoadWindow } from "./load-window.js";
import { carrier, type Tracker } from "./tracker.js";

/** Tool titles and ids seen so far, bounded. */
const REMEMBERED = 512;

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > REMEMBERED) {
    map.delete(map.keys().next().value as string);
  }
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

/** Claude cuts a longer delay to this, and so does core. */
const MAX_DELAY_SECS = 3600;
/** Core's grace after a wake time while the prompt is still open (`OFF_PROTOCOL_WORK_GRACE_FLOOR`). */
const PROMPT_GRACE_MS = 30 * 60_000;

const MAX_TIMER_MS = 2 ** 31 - 1;

const NUMERIC = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** `delaySeconds` as a finite, non-negative number of seconds, at most an hour: a number or a numeric string. */
function delaySeconds(raw: Record<string, unknown>): number | null {
  const value = raw.delaySeconds;
  const secs = typeof value === "number" ? value : typeof value === "string" && NUMERIC.test(value) ? Number(value) : NaN;
  return Number.isFinite(secs) && secs >= 0 ? Math.min(secs, MAX_DELAY_SECS) : null;
}

/**
 * A metadata-only update, as core reads it: no title, args, status, or content,
 * only `_meta`. Anything else is an ordinary tool update.
 */
function metadataOnly(update: Record<string, unknown>): boolean {
  const empty = (v: unknown) => v == null || (Array.isArray(v) && v.length === 0);
  return update.title == null && update.rawInput == null && empty(update.content) && (update.status == null || update.status === "pending");
}

/**
 * Side effect: a launch calls `tracker.open`, which starts the tailers that end
 * the task and, except for a Monitor, renews its lease. `now` is the clock, in epoch milliseconds.
 * While `loadWindow` says a session is loading, its frames and its subagents' are a replay of old
 * tool calls: they emit nothing and open no task (core drops them too). When a prompt
 * opens or ends there, the session's wakeup lease is released through `tracker.send`.
 */
export function createClaudeLifecycle(tracker: Tracker, now: () => number = Date.now, loadWindow?: LoadWindow): Interpreter {
  const titles = new Map<string, string>();
  const armed = new Map<string, true>();
  /** Each session's pending wake times by tool call. Core arms no watchdog for a claimed wakeup, so a lease covers them. */
  const wakes = new Map<string, Map<string, number>>();
  /** The wakes each unfinished stop call is to cancel. */
  const stopping = new Map<string, string[]>();
  /** The main session of each subagent's session. Claude keeps a transcript under the main one only. */
  const roots = new Map<string, string>();
  /** When each running subagent's current run was announced. */
  const runStarts = new Map<string, number>();

  /** The session's lease until its latest pending wake (plus the grace), which expires on its own, or its release when none is left. */
  const cover = (sessionId: string, pending: Map<string, number>): LeaseOp => {
    // Core keys leases by id alone, across sessions.
    const lease = { id: `wakeup:${sessionId}`, kind: "task" } as const;
    tracker.cancel(lease.id);
    const grace = loadWindow?.openPrompt(sessionId) != null ? PROMPT_GRACE_MS : 0;
    const left = Math.max(...pending.values()) + grace - now();
    if (left < 0) {
      wakes.delete(sessionId);
      return { ...lease, op: "release" };
    }
    if (left > LEASE_TTL_MAX_MS) {
      // One lease lasts an hour at most, so it is renewed once the rest fits in one.
      tracker.schedule(lease.id, Math.min(left - LEASE_TTL_MAX_MS, PROMPT_GRACE_MS), () => tracker.send(leaseFrame(sessionId, pending)));
    }
    return { ...lease, op: "acquire", ttl_ms: Math.min(Math.max(1, Math.ceil(left)), LEASE_TTL_MAX_MS) };
  };

  /** A lease with no wakeup. Core would read a plain update after a turn has ended as the start of a new one, and skips an ephemeral one. */
  const leaseFrame = (sessionId: string, pending: Map<string, number>): Emission => ({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
    aoe: { ephemeral: true, lease: cover(sessionId, pending) },
  });

  // Core covered a wake only within the turn that set it: the next prompt dropped it. A lease kept
  // past that would hide a hung prompt and hold open later turns that nobody prompted. The release
  // does not wait for an agent frame, since a hung prompt sends none.
  if (loadWindow) {
    loadWindow.onPromptChange = (sessionId) => {
      if (wakes.has(sessionId)) {
        tracker.send(leaseFrame(sessionId, new Map()));
      }
    };
  }

  /**
   * Claude kills the shells of a foreground subagent when it ends, and of any subagent when it is cancelled,
   * and writes no notification for them. A background subagent's shells go on. The main transcript tells
   * which one ended (see `task-transcript.ts`), but only for a direct child that did not fail.
   */
  const subagentEnds = (child: string, { state, stopReason }: Record<string, unknown>, nested: boolean): Emission[] => {
    if (state !== "idle" && state !== "unknown") {
      return [];
    }
    runStarts.delete(child);
    if (stopReason === "cancelled") {
      return tracker.stopSession(child);
    }
    return nested || stopReason !== "end_turn" ? tracker.releaseSession(child) : [];
  };

  return (frame: Frame): Emission[] => {
    const { value } = frame;
    loadWindow?.onAgentFrame(value);
    if (value.method !== "session/update" || !isObject(value.params)) {
      return [];
    }
    const sessionId = text(value.params.sessionId);
    const update = value.params.update;
    if (!sessionId || !isObject(update)) {
      return [];
    }
    const kind = update.sessionUpdate;
    const rootSessionId = roots.get(sessionId) ?? sessionId;
    const child = kind === "subagent_update" ? text(update.sessionId) : null;
    if (child) {
      remember(roots, child, rootSessionId);
    }
    if (loadWindow?.isLoading(rootSessionId)) {
      return [];
    }
    if (child && isObject(update.state)) {
      if (update.state.state === "running" && !runStarts.has(child)) {
        remember(runStarts, child, now());
      }
      return subagentEnds(child, update.state, rootSessionId !== sessionId);
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") {
      return [];
    }
    const toolCallId = text(update.toolCallId);
    if (!toolCallId) {
      return [];
    }
    const out = (aoe: AoePrimitives): Emission[] => [{ sessionId, update: carrier(toolCallId), aoe }];

    const title = text(update.title);
    if (title) {
      remember(titles, toolCallId, title);
    }
    if (update.status === "failed") {
      stopping.delete(toolCallId);
      const pending = wakes.get(sessionId);
      if (pending?.delete(toolCallId)) {
        return [leaseFrame(sessionId, pending)];
      }
    }
    const raw = update.rawInput;
    if (isObject(raw)) {
      // A wake tool's args can arrive on the tool call or on a later, untitled update.
      const tool = title ?? titles.get(toolCallId);
      const mark = `${tool}:${toolCallId}`;
      if (tool === "ScheduleWakeup" && raw.stop === true && !armed.has(mark) && update.status !== "failed") {
        // Ends the loop: Claude cancels the wakes pending now, once the call succeeds.
        remember(armed, mark, true);
        remember(stopping, toolCallId, [...(wakes.get(sessionId)?.keys() ?? [])]);
      }
      if (tool === "ScheduleWakeup" && !armed.has(mark) && update.status !== "failed") {
        const secs = delaySeconds(raw);
        if (secs !== null) {
          const at = now() + secs * 1000;
          const pending = wakes.get(sessionId) ?? new Map<string, number>();
          remember(armed, mark, true);
          // Only wakes past their grace go: any other may still be the latest.
          for (const [id, due] of pending) {
            if (due + PROMPT_GRACE_MS < now()) {
              pending.delete(id);
            }
          }
          pending.set(toolCallId, at);
          remember(wakes, sessionId, pending);
          return out({
            wakeup: { at: new Date(at).toISOString(), reason: typeof raw.reason === "string" ? raw.reason : null },
            lease: cover(sessionId, pending),
          });
        }
      } else if (tool === "Monitor" && !armed.has(mark)) {
        // The adapter's initial tool call carries empty args, which must not arm it.
        const description = typeof raw.description === "string" ? raw.description : null;
        if (description !== null || typeof raw.command === "string") {
          remember(armed, mark, true);
          return [{ sessionId: rootSessionId, update: carrier(toolCallId), aoe: { monitor: { description } } }];
        }
      }
    }

    const cancelled = update.status === "completed" ? stopping.get(toolCallId) : undefined;
    if (cancelled) {
      stopping.delete(toolCallId);
      const pending = wakes.get(sessionId);
      if (!pending) {
        return [];
      }
      cancelled.forEach((id) => pending.delete(id));
      return [leaseFrame(sessionId, pending)];
    }

    if (kind !== "tool_call_update" || !metadataOnly(update)) {
      return [];
    }
    const meta = isObject(update._meta) ? update._meta : null;
    const claude = meta && isObject(meta.claudeCode) ? meta.claudeCode : null;
    const response = claude && isObject(claude.toolResponse) ? claude.toolResponse : null;
    if (!claude || !response) {
      return [];
    }
    const call = { sessionId, rootSessionId, toolCallId, runStartedAt: runStarts.get(sessionId) };
    switch (claude.toolName) {
      case "Bash": {
        const taskId = text(response.backgroundTaskId);
        if (!taskId) {
          return [];
        }
        // Shown with the monitor badge, as both are off-turn work that reports back later.
        const started = tracker.open({ ...call, taskId, monitor: true });
        return started ? [started] : [];
      }
      case "Workflow": {
        const taskId = text(response.taskId);
        const runId = text(response.runId);
        if (response.status !== "async_launched" || !taskId || !runId) {
          return [];
        }
        const name = text(response.workflowName) ?? "Workflow";
        const transcriptDir = typeof response.transcriptDir === "string" ? response.transcriptDir : "";
        const started = tracker.open({ ...call, taskId, workflow: { runId, name, transcriptDir } });
        return started ? [started] : [];
      }
      case "Monitor": {
        const taskId = text(response.taskId);
        if (taskId) {
          const { timeoutMs } = response;
          const timed = typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMER_MS;
          tracker.open({ ...call, taskId, watch: timed ? { timeoutMs } : {} });
        }
        return [];
      }
      case "TaskStop": {
        const taskId = text(response.task_id);
        const message = response.message;
        if (!taskId || typeof message !== "string" || !message.startsWith("Successfully stopped task")) {
          return [];
        }
        // Only a task this tracker holds open can end: an end needs its start.
        return tracker.stop(rootSessionId, taskId);
      }
      default:
        return [];
    }
  };
}
