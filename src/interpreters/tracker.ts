// Holds the open background tasks and workflow runs of a session. Each launch
// holds one task lease for `ttl_ms`, renewed every ttl/2 until its task ends as
// reported by the transcript tailer.

import type { Emission, RunProgress, TaskOutcome } from "../proxy-sdk/index.js";
import { followJournal } from "./workflow-journal.js";
import type { FileSource } from "./file-source.js";
import { followTask, type TaskEnd } from "./task-transcript.js";

export const TASK_TTL_MS = 60_000;
/** Conservative local tracking budget. Workflows also follow a journal. Core's shared lease bound is 256. */
export const MAX_OPEN = 128;

export interface TaskLaunch {
  sessionId: string;
  taskId: string;
  /** The launching tool call: its transcript notification must name it, and every emission rides on it. */
  toolCallId: string;
  workflow?: { runId: string; name: string; transcriptDir: string };
  /** Arms the monitor badge on the opening `started` emission (not on renewals). */
  monitor?: boolean;
}

interface Open {
  launch: TaskLaunch;
  progress: RunProgress | null;
  timer: ReturnType<typeof setTimeout> | null;
  tails: Array<{ stop(): void }>;
}

export interface TrackerOptions {
  /** Where renewals and ends go, normally `proxy.emit`. */
  emit(emission: Emission): void;
  files: FileSource;
  ttlMs?: number;
}

/** A task costs one tracking slot, and its workflow journal costs another (one wire lease either way). */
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
   * takes it over. Null when the tracker holds `MAX_OPEN` already: the launch is ignored.
   */
  open(launch: TaskLaunch): Emission | null {
    const key = keyOf(launch.sessionId, launch.taskId);
    let task = this.tasks.get(key);
    if (task && task.launch.toolCallId !== launch.toolCallId) {
      this.close(key);
      task = undefined;
    }
    if (!task) {
      if (this.load() + units(launch) > MAX_OPEN) {
        return null;
      }
      task = { launch, progress: launch.workflow ? { label: launch.workflow.name } : null, timer: null, tails: [] };
      this.tasks.set(key, task);
      this.follow(key, task);
    }
    this.arm(key, task);
    return this.started(task, launch.monitor);
  }

  /** The `ended` emission of an open task, or null when it is not open (an end needs its start). */
  end(sessionId: string, taskId: string, outcome: { status?: TaskOutcome; exitCode?: number }): Emission | null {
    const key = keyOf(sessionId, taskId);
    const task = this.tasks.get(key);
    if (!task) {
      return null;
    }
    this.close(key);
    const { launch } = task;
    return {
      sessionId,
      update: carrier(launch.toolCallId),
      aoe: launch.workflow
        ? { workflow_run: { id: launch.workflow.runId, state: "ended" } }
        : {
            background_task: {
              id: taskId,
              state: "ended",
              ...(outcome.status && { status: outcome.status }),
              ...(outcome.exitCode !== undefined && { exit_code: outcome.exitCode }),
            },
          },
    };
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
    for (const { launch } of this.tasks.values()) {
      total += units(launch);
    }
    return total;
  }

  private started(task: Open, monitor = false): Emission {
    const { launch } = task;
    return {
      sessionId: launch.sessionId,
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
        sessionId: launch.sessionId,
        taskId: launch.taskId,
        toolCallId: launch.toolCallId,
        // A tailer that a takeover stopped may still report once: only the current launch can end the task.
        onEnd: (outcome: TaskEnd) => this.tasks.get(key) === task && this.send(this.end(launch.sessionId, launch.taskId, outcome)),
        // With no end seen, the status stays unknown.
        onGone: () => this.tasks.get(key) === task && this.send(this.end(launch.sessionId, launch.taskId, {})),
      }),
    );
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
  send(emission: Emission | null): void {
    if (!emission) {
      return;
    }
    try {
      this.opts.emit(emission);
    } catch (err) {
      console.error("claude-proxy: cannot emit a lifecycle frame:", err);
    }
  }
}
