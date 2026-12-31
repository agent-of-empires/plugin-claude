// Holds the open background tasks, workflow runs and watches of a session, until
// each ends as reported by the transcript tailer. A task or run holds one task
// lease for `ttl_ms`, renewed every ttl/2. A watch (a Monitor) holds none and
// ends on its own timeout too.

import type { AoePrimitives, Emission, RunProgress, TaskOutcome } from "../proxy-sdk/index.js";
import { followJournal } from "./workflow-journal.js";
import type { FileSource } from "./file-source.js";
import { followTask, type TaskEnd } from "./task-transcript.js";

export const TASK_TTL_MS = 60_000;
/** Conservative local tracking budget. Workflows also follow a journal. Core's shared lease bound is 256. */
export const MAX_OPEN = 128;

export interface TaskLaunch {
  sessionId: string;
  /**
   * Whose transcript records the end. Differs from `sessionId` for a subagent. Every frame goes out on it: on a
   * subagent's session, core reads a renewal as activity that opens a turn, or ignores the primitives.
   */
  rootSessionId: string;
  taskId: string;
  /** The launching tool call: its transcript notification must name it, and every emission rides on it. */
  toolCallId: string;
  workflow?: { runId: string; name: string; transcriptDir: string };
  /** Arms the monitor badge on the opening `started` emission (not on renewals). An end with a known status ends it too. */
  monitor?: boolean;
  watch?: { timeoutMs?: number };
  /** When the launching subagent's current run was announced, in epoch milliseconds. */
  runStartedAt?: number;
}

interface Open {
  launch: TaskLaunch;
  progress: RunProgress | null;
  timer: ReturnType<typeof setTimeout> | null;
  tails: Array<{ stop(): void }>;
  /** A watch whose transcript cannot be found: nothing is read for it, so it takes no slot. */
  lost?: boolean;
  /** Its lease is gone, and its end may never be written: the first to go when the tracker is full. */
  released?: boolean;
}

export interface TrackerOptions {
  /** Where renewals and ends go, normally `proxy.emit`. */
  emit(emission: Emission): void;
  files: FileSource;
  ttlMs?: number;
}

/** A task costs one tracking slot, and its workflow journal costs another (one wire lease either way, none for a watch). */
const units = (launch: TaskLaunch) => (launch.workflow ? 2 : 1);

const keyOf = (sessionId: string, taskId: string) => `${sessionId}\0${taskId}`;

/** The update body every lifecycle emission rides on: it changes nothing about the tool call. */
export const carrier = (toolCallId: string): Record<string, unknown> => ({ sessionUpdate: "tool_call_update", toolCallId });

export class Tracker {
  private readonly tasks = new Map<string, Open>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ttlMs: number;

  constructor(private readonly opts: TrackerOptions) {
    this.ttlMs = opts.ttlMs ?? TASK_TTL_MS;
  }

  /**
   * Starts holding a task (and its workflow run) open and returns the `started`
   * emission for the caller to emit. Tailers start as a side effect. Opening a
   * task that is open already renews it; a new launch under the same task id
   * takes it over. A full tracker drops its oldest released tasks for
   * a new launch, or ignores the launch and returns null when they don't free enough slots.
   * Also null for a watch: it has no lease to renew, and its timeout counts from the first open.
   */
  open(launch: TaskLaunch): Emission | null {
    const key = keyOf(launch.sessionId, launch.taskId);
    let task = this.tasks.get(key);
    if (task && task.launch.toolCallId !== launch.toolCallId) {
      this.close(key);
      task = undefined;
    }
    if (!task) {
      const excess = this.load() + units(launch) - MAX_OPEN;
      if (excess > 0) {
        const released = [...this.tasks].filter(([, open]) => open.released && !open.lost);
        if (released.length < excess) {
          return null;
        }
        released.slice(0, excess).forEach(([oldest]) => this.close(oldest));
      }
      task = { launch, progress: launch.workflow ? { label: launch.workflow.name } : null, timer: null, tails: [] };
      this.tasks.set(key, task);
      this.follow(key, task);
    }
    if (task.launch.watch) {
      return null;
    }
    this.arm(key, task);
    return this.started(task, launch.monitor);
  }

  /** The `ended` emissions of an open task, none when it is not open (an end needs its start). */
  end(sessionId: string, taskId: string, outcome: { status?: TaskOutcome; exitCode?: number }): Emission[] {
    const key = keyOf(sessionId, taskId);
    const task = this.tasks.get(key);
    if (!task) {
      return [];
    }
    this.close(key);
    const { launch } = task;
    const emission = (aoe: AoePrimitives): Emission => ({ sessionId: launch.rootSessionId, update: carrier(launch.toolCallId), aoe });
    if (launch.workflow) {
      return [emission({ workflow_run: { id: launch.workflow.runId, state: "ended" } })];
    }
    // Core ends a monitor's wait only by the tool call id it rode on.
    const waitEnd = emission({ background_task: { id: launch.toolCallId, state: "ended", status: outcome.status } });
    if (launch.watch) {
      return [waitEnd];
    }
    const ends = [
      emission({
        background_task: {
          id: taskId,
          state: "ended",
          ...(outcome.status && { status: outcome.status }),
          ...(outcome.exitCode !== undefined && { exit_code: outcome.exitCode }),
        },
      }),
    ];
    if (launch.monitor && outcome.status) {
      ends.push(waitEnd);
    }
    return ends;
  }

  /** Ends a task as stopped, whichever session under this root started it. */
  stop(rootSessionId: string, taskId: string): Emission[] {
    const task = [...this.tasks.values()].find(({ launch }) => launch.rootSessionId === rootSessionId && launch.taskId === taskId);
    return task ? this.end(task.launch.sessionId, taskId, { status: "stopped" }) : [];
  }

  /** Ends every open task of a session as stopped. */
  stopSession(sessionId: string): Emission[] {
    return this.ofSession(sessionId).flatMap(({ launch }) => this.end(sessionId, launch.taskId, { status: "stopped" }));
  }

  /** Releases the lease of every open task of a session. A Bash is then followed as a watch, so its wait still ends with it. */
  releaseSession(sessionId: string): Emission[] {
    return this.ofSession(sessionId).flatMap((task) => {
      const { launch } = task;
      if (launch.watch) {
        return [];
      }
      if (launch.workflow) {
        return this.end(sessionId, launch.taskId, {});
      }
      if (task.timer) {
        clearTimeout(task.timer);
        task.timer = null;
      }
      task.launch = { ...launch, watch: {} };
      task.released = true;
      return [{ sessionId: launch.rootSessionId, update: carrier(launch.toolCallId), aoe: { background_task: { id: launch.taskId, state: "ended" } } }];
    });
  }

  private ofSession(sessionId: string): Open[] {
    return [...this.tasks.values()].filter(({ launch }) => launch.sessionId === sessionId);
  }

  /** Calls `run` once after `ms`, unless `cancel`, another call with this key or `dispose` comes first. */
  schedule(key: string, ms: number, run: () => void): void {
    this.cancel(key);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      run();
    }, ms);
    timer.unref();
    this.timers.set(key, timer);
  }

  cancel(key: string): void {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }

  dispose(): void {
    for (const key of [...this.timers.keys()]) {
      this.cancel(key);
    }
    for (const key of [...this.tasks.keys()]) {
      this.close(key);
    }
    this.opts.files.close?.();
  }

  private load(): number {
    let total = 0;
    for (const { launch, lost } of this.tasks.values()) {
      total += lost ? 0 : units(launch);
    }
    return total;
  }

  private started(task: Open, monitor = false): Emission {
    const { launch } = task;
    return {
      sessionId: launch.rootSessionId,
      update: carrier(launch.toolCallId),
      aoe: {
        // The workflow primitive holds its own task lease. Emitting a background
        // task as well would show the same launch as a shell and as a run.
        ...(launch.workflow
          ? { workflow_run: { id: launch.workflow.runId, state: "started" as const, ttl_ms: this.ttlMs, progress: task.progress } }
          : { background_task: { id: launch.taskId, state: "started" as const, ttl_ms: this.ttlMs } }),
        ...(monitor && { monitor: { description: null } }),
      },
    };
  }

  private follow(key: string, task: Open): void {
    const { launch } = task;
    task.tails.push(
      followTask({
        files: this.opts.files,
        sessionId: launch.rootSessionId,
        agentId: launch.sessionId,
        taskId: launch.taskId,
        toolCallId: launch.toolCallId,
        runStartedAt: launch.runStartedAt,
        onEnd: (outcome: TaskEnd) => this.finish(key, task, outcome),
        // With no end seen, the status stays unknown. A watch stays open for its timeout or TaskStop.
        onGone: () => {
          if (task.launch.watch) {
            task.lost = true;
          } else {
            this.finish(key, task, {});
          }
        },
      }),
    );
    if (launch.watch?.timeoutMs) {
      // Claude reports a Monitor's timeout without a status, so only a timer can end it.
      task.timer = setTimeout(() => this.finish(key, task, { status: "stopped" }), launch.watch.timeoutMs);
      task.timer.unref();
    }
    if (launch.workflow) {
      const { name, transcriptDir } = launch.workflow;
      task.tails.push(
        followJournal({
          files: this.opts.files,
          transcriptDir,
          onProgress: (counts) => {
            if (this.tasks.get(key) === task) {
              task.progress = { label: name, ...counts };
              this.arm(key, task);
              this.send(this.started(task));
            }
          },
        }),
      );
    }
  }

  /** A timer or tailer that a takeover stopped may still report once: only the current launch can end the task. */
  private finish(key: string, task: Open, outcome: { status?: TaskOutcome; exitCode?: number }): void {
    if (this.tasks.get(key) === task) {
      this.end(task.launch.sessionId, task.launch.taskId, outcome).forEach((e) => this.send(e));
    }
  }

  /** (Re)starts the renewal timer: a chain of single timeouts, so renewals never overlap. */
  private arm(key: string, task: Open): void {
    if (task.timer) {
      clearTimeout(task.timer);
    }
    task.timer = setTimeout(() => {
      task.timer = null;
      if (this.tasks.get(key) === task) {
        this.arm(key, task);
        this.send(this.started(task));
      }
    }, Math.max(1, Math.floor(this.ttlMs / 2)));
    task.timer.unref();
  }

  private close(key: string): void {
    const task = this.tasks.get(key);
    if (!task) {
      return;
    }
    this.tasks.delete(key);
    if (task.timer) {
      clearTimeout(task.timer);
    }
    for (const tail of task.tails) {
      tail.stop();
    }
  }

  /** Timers and tailers have no caller to throw to, and an emit after the run ended is ignored. */
  send(emission: Emission): void {
    try {
      this.opts.emit(emission);
    } catch (err) {
      console.error("claude-proxy: cannot emit a lifecycle frame:", err);
    }
  }
}
