// Claude's off-turn work as `_meta.aoe` lifecycle primitives, ported 1:1 from
// core's `src/acp/acp_client/raw_input.rs`:
//
//   Bash with toolResponse.backgroundTaskId     -> background_task started + monitor
//   Workflow with status "async_launched"       -> background_task + workflow_run started
//   TaskStop "Successfully stopped task ..."    -> background_task ended (stopped)
//   ScheduleWakeup with rawInput.delaySeconds   -> wakeup + a lease
//   Monitor with rawInput.description/.command  -> monitor
//
// Every emission rides on a `tool_call_update` of the same tool call with no other
// field: the lifecycle primitives are forbidden with `ephemeral: true`, so the
// frame reaches the reducer as an empty update. The ends of tasks come from the
// transcript, see `task-transcript.ts`.

import { isObject, LEASE_TTL_MAX_MS } from "../proxy-sdk/envelope.js";
import type { AoePrimitives, Emission, Frame, Interpreter, LeaseOp } from "../proxy-sdk/index.js";
import type { LoadWindow } from "./load-window.js";
import { carrier, type Tracker } from "./tracker.js";

interface Wake {
  /** Epoch milliseconds. */
  at: number;
  /** Whether a prompt was open when it was set. */
  prompted: boolean;
}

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
 * the task and renews its lease. `now` is the clock, in epoch milliseconds.
 * While `loadWindow` says a session is loading, its frames are a replay of old
 * tool calls: they emit nothing and open no task (core drops them too).
 */
export function createClaudeLifecycle(tracker: Tracker, now: () => number = Date.now, loadWindow?: LoadWindow): Interpreter {
  const titles = new Map<string, string>();
  const armed = new Map<string, true>();
  /** Each session's pending wakes by tool call. Core arms no watchdog for a claimed wakeup, so a lease covers them. */
  const wakes = new Map<string, Map<string, Wake>>();

  /** The session's lease until its latest pending wake, which expires on its own, or its release when none is left. */
  const cover = (sessionId: string, pending: Map<string, Wake>): LeaseOp => {
    // Core keys leases by id alone, across sessions.
    const lease = { id: `wakeup:${sessionId}`, kind: "task" } as const;
    const left = Math.max(...[...pending.values()].map(({ at }) => at)) - now();
    if (left < 0) {
      wakes.delete(sessionId);
      return { ...lease, op: "release" };
    }
    return { ...lease, op: "acquire", ttl_ms: Math.min(Math.max(1, Math.ceil(left)), LEASE_TTL_MAX_MS) };
  };

  /** A lease with no wakeup. Core would read a plain update after a turn has ended as the start of a new one, and skips an ephemeral one. */
  const leaseFrame = (sessionId: string, pending: Map<string, Wake>): Emission => ({
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
    aoe: { ephemeral: true, lease: cover(sessionId, pending) },
  });

  /**
   * A wake set in a prompt is covered only until that prompt ends, as core did it: a live lease
   * also holds open any later turn that nobody prompted. One set in such a turn stays covered.
   */
  const endPrompts = (): Emission[] =>
    [...wakes].flatMap(([sessionId, pending]) => {
      const ended = [...pending].filter(([, wake]) => wake.prompted).map(([toolCallId]) => toolCallId);
      if (ended.length === 0 || loadWindow?.openPrompt(sessionId) != null) {
        return [];
      }
      ended.forEach((toolCallId) => pending.delete(toolCallId));
      return [leaseFrame(sessionId, pending)];
    });

  return (frame: Frame): Emission[] => {
    const { value } = frame;
    loadWindow?.onAgentFrame(value);
    if (value.method === undefined) {
      return endPrompts();
    }
    if (value.method !== "session/update" || !isObject(value.params)) {
      return [];
    }
    const sessionId = text(value.params.sessionId);
    const update = value.params.update;
    if (!sessionId || !isObject(update) || loadWindow?.isLoading(sessionId)) {
      return [];
    }
    const kind = update.sessionUpdate;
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
      if (tool === "ScheduleWakeup" && raw.stop === true) {
        // Ends the loop: Claude cancels its pending wakes.
        return wakes.has(sessionId) ? [leaseFrame(sessionId, new Map())] : [];
      }
      if (tool === "ScheduleWakeup" && !armed.has(mark) && update.status !== "failed") {
        const secs = delaySeconds(raw);
        if (secs !== null) {
          const at = now() + secs * 1000;
          const pending = wakes.get(sessionId) ?? new Map<string, Wake>();
          remember(armed, mark, true);
          remember(pending, toolCallId, { at, prompted: loadWindow?.openPrompt(sessionId) != null });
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
          return out({ monitor: { description } });
        }
      }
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
    switch (claude.toolName) {
      case "Bash": {
        const taskId = text(response.backgroundTaskId);
        if (!taskId) {
          return [];
        }
        // Shown with the monitor badge, as both are off-turn work that reports back later.
        const started = tracker.open({ sessionId, taskId, toolCallId, monitor: true });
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
        const started = tracker.open({ sessionId, taskId, toolCallId, workflow: { runId, name, transcriptDir } });
        return started ? [started] : [];
      }
      case "TaskStop": {
        const taskId = text(response.task_id);
        const message = response.message;
        if (!taskId || typeof message !== "string" || !message.startsWith("Successfully stopped task")) {
          return [];
        }
        // Only a task this tracker holds open can end: an end needs its start.
        const ended = tracker.end(sessionId, taskId, { status: "stopped" });
        return ended ? [ended] : [];
      }
      default:
        return [];
    }
  };
}
