import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_OPEN, Tracker, TASK_TTL_MS } from "../../src/interpreters/tracker";
import type { Emission } from "../../src/proxy-sdk/index";
import { FakeFiles, STORE, expectValid, settle } from "./fakes";

const SESSION = "sess-1";
const TRANSCRIPT = `${STORE}/projects/-enc/${SESSION}.jsonl`;
const DIR = `${STORE}/projects/-enc/${SESSION}/subagents/workflows/wf_1`;

const notification = (taskId: string, status: string, summary?: string) =>
  JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>${status}</status>\n${
      summary === undefined ? "" : `<summary>${summary}</summary>\n`
    }</task-notification>`,
  }) + "\n";

describe("Tracker", () => {
  let files: FakeFiles;
  let emitted: Emission[];
  let tracker: Tracker;
  const launch = { sessionId: SESSION, taskId: "t-1", toolCallId: "toolu_1" };

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeFiles();
    files.put(TRANSCRIPT, "");
    emitted = [];
    tracker = new Tracker({ files, emit: (e) => emitted.push(e) });
  });
  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
  });

  it("returns the started emission and renews it every ttl/2", async () => {
    const started = tracker.open(launch)!;
    expect(expectValid(started)).toMatchObject({ background_task: { id: "t-1", state: "started", ttl_ms: TASK_TTL_MS } });
    expect(started.update).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "toolu_1" });
    expect(emitted).toEqual([]);
    await settle(TASK_TTL_MS / 2);
    expect(emitted).toHaveLength(1);
    await settle(TASK_TTL_MS);
    expect(emitted).toHaveLength(3);
    emitted.forEach((e) => expect(expectValid(e)).toMatchObject({ background_task: { id: "t-1", state: "started" } }));
    expect(TASK_TTL_MS).toBeLessThanOrEqual(3_600_000);
  });

  it("opening a task that is open renews it without a second tailer", async () => {
    tracker.open(launch);
    await settle();
    tracker.open(launch);
    expect(files.listeners.size).toBe(1);
    expect(vi.getTimerCount()).toBe(2); // the renewal timer and the tailer's re-read
  });

  it("a new launch under the same task id takes it over, and the old tailer cannot end it", async () => {
    tracker.open(launch);
    await settle();
    tracker.open({ ...launch, toolCallId: "toolu_2" });
    await settle();
    expect(files.listeners.size).toBe(1);
    files.append(TRANSCRIPT, notification("t-1", "completed")); // names toolu_1
    files.fire();
    await settle(100);
    expect(emitted).toEqual([]);
  });

  it("ends a task from its notification, with status and exit code, once", async () => {
    tracker.open(launch);
    await settle();
    files.append(TRANSCRIPT, notification("t-1", "failed", 'Background command "make" failed (exit code 2)'));
    files.fire();
    await settle(100);
    expect(emitted).toHaveLength(1);
    expect(expectValid(emitted[0])).toEqual(expect.objectContaining({ background_task: { id: "t-1", state: "ended", status: "failed", exit_code: 2 } }));
    // Nothing renews or ends it again.
    files.append(TRANSCRIPT, notification("t-1", "completed"));
    files.fire();
    await settle(TASK_TTL_MS * 2);
    expect(emitted).toHaveLength(1);
    expect(tracker.end(SESSION, "t-1", { status: "stopped" })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a task that already ended in the transcript ends at once (replayed launch)", async () => {
    files.put(TRANSCRIPT, notification("t-1", "completed"));
    tracker.open(launch);
    await settle();
    expect(emitted.map((e) => e.aoe.background_task)).toEqual([{ id: "t-1", state: "ended", status: "completed" }]);
  });

  it("ends a task with no status when its transcript cannot be found, after the started frame", async () => {
    files.contents.clear();
    tracker.open(launch);
    expect(emitted).toEqual([]);
    await settle();
    expect(emitted).toHaveLength(1);
    expect(expectValid(emitted[0]).background_task).toEqual({ id: "t-1", state: "ended" });
    await settle(TASK_TTL_MS * 2);
    expect(emitted).toHaveLength(1);
  });

  it("ignores a launch beyond MAX_OPEN, with no emission and no tailer, until an end frees a slot", async () => {
    for (let i = 0; i < MAX_OPEN; i += 1) {
      expect(tracker.open({ ...launch, taskId: `t-${i}` })).not.toBeNull();
    }
    await settle();
    const tailers = files.listeners.size;
    expect(tracker.open({ ...launch, taskId: "extra" })).toBeNull();
    await settle();
    expect(files.listeners.size).toBe(tailers);
    expect(emitted).toEqual([]);
    // Renewing one that is open is not a new launch.
    expect(tracker.open({ ...launch, taskId: "t-0" })).not.toBeNull();
    expect(tracker.end(SESSION, "t-0", { status: "stopped" })).not.toBeNull();
    expect(tracker.open({ ...launch, taskId: "extra" })).not.toBeNull();
  });

  it("preserves the two tracking slots of a workflow at MAX_OPEN", () => {
    for (let i = 0; i < MAX_OPEN - 1; i += 1) {
      tracker.open({ ...launch, taskId: `t-${i}` });
    }
    expect(tracker.open({ ...launch, taskId: "wf", workflow: { runId: "wf_1", name: "w", transcriptDir: DIR } })).toBeNull();
    expect(tracker.open({ ...launch, taskId: "plain" })).not.toBeNull();
    expect(tracker.end(SESSION, "t-0", {})).not.toBeNull();
    expect(tracker.end(SESSION, "t-1", {})).not.toBeNull();
    expect(tracker.open({ ...launch, taskId: "wf", workflow: { runId: "wf_1", name: "w", transcriptDir: DIR } })).not.toBeNull();
    expect(tracker.open({ ...launch, taskId: "extra" })).toBeNull();
    expect(tracker.end(SESSION, "wf", {})).not.toBeNull();
    expect(tracker.open({ ...launch, taskId: "extra" })).not.toBeNull();
    expect(tracker.open({ ...launch, taskId: "extra2" })).not.toBeNull();
  });

  it("dispose closes the file source", () => {
    files.close = vi.fn();
    tracker.dispose();
    expect(files.close).toHaveBeenCalledOnce();
  });

  it("end() is the one dedupe point: a stop then a notification emits one end", async () => {
    tracker.open(launch);
    const stopped = tracker.end(SESSION, "t-1", { status: "stopped" });
    expect(stopped && expectValid(stopped)).toMatchObject({ background_task: { id: "t-1", state: "ended", status: "stopped" } });
    expect(tracker.end(SESSION, "t-1", { status: "stopped" })).toBeNull();
    files.append(TRANSCRIPT, notification("t-1", "completed"));
    await settle(60_000);
    expect(emitted).toEqual([]);
  });

  describe("a workflow run", () => {
    const wf = { ...launch, taskId: "wfgxmundi", workflow: { runId: "wf_1", name: "drafts", transcriptDir: DIR } };

    it("emits only a run, reports journal progress and ends with its task", async () => {
      files.put(`${DIR}/journal.jsonl`, '{"type":"started","agentId":"a1"}\n{"type":"started","agentId":"a2"}\n{"type":"result","agentId":"a1"}\n');
      const started = tracker.open(wf)!;
      expect(expectValid(started)).toMatchObject({
        workflow_run: { id: "wf_1", state: "started", ttl_ms: TASK_TTL_MS, progress: { label: "drafts" } },
      });
      expect(started.aoe).not.toHaveProperty("background_task");
      await settle();
      expect(emitted).toHaveLength(1);
      expect(expectValid(emitted[0]).workflow_run).toEqual({ id: "wf_1", state: "started", ttl_ms: TASK_TTL_MS, progress: { label: "drafts", completed: 1, total: 2 } });
      // Renewals keep the latest progress.
      await settle(TASK_TTL_MS / 2);
      expect(expectValid(emitted.at(-1)!).workflow_run).toMatchObject({ progress: { completed: 1, total: 2 } });
      for (const e of emitted) {
        expect(expectValid(e)).not.toHaveProperty("background_task");
      }

      files.append(TRANSCRIPT, notification("wfgxmundi", "completed"));
      files.fire();
      await settle(100);
      const ended = emitted.at(-1)!;
      expect(expectValid(ended)).toMatchObject({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(ended.aoe).toEqual({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(ended.update).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "toolu_1" });
      const count = emitted.length;
      await settle(TASK_TTL_MS * 2);
      expect(emitted).toHaveLength(count);
      expect(tracker.end(SESSION, wf.taskId, { status: "completed" })).toBeNull();
      expect(files.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("renews an open workflow without starting another pair of tailers", async () => {
      files.put(`${DIR}/journal.jsonl`, "");
      tracker.open(wf);
      await settle();
      const renewed = tracker.open(wf)!;
      expect(expectValid(renewed)).toMatchObject({ workflow_run: { id: "wf_1", state: "started", ttl_ms: TASK_TTL_MS } });
      expect(renewed.aoe).not.toHaveProperty("background_task");
      expect(files.listeners.size).toBe(2);
    });

    it("ends only the run when the workflow's transcript cannot be found", async () => {
      files.contents.clear();
      const started = tracker.open(wf)!;
      expect(started.aoe).not.toHaveProperty("background_task");
      await settle();
      expect(emitted).toHaveLength(1);
      expect(expectValid(emitted[0])).toMatchObject({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(emitted[0].aoe).toEqual({ workflow_run: { id: "wf_1", state: "ended" } });
      await settle(TASK_TTL_MS * 2);
      expect(emitted).toHaveLength(1);
    });

    it("ends only the run once when stopped before its transcript notification", async () => {
      tracker.open(wf);
      await settle();
      const stopped = tracker.end(SESSION, wf.taskId, { status: "stopped" })!;
      expect(expectValid(stopped)).toMatchObject({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(stopped.aoe).toEqual({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(stopped.update).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "toolu_1" });
      files.append(TRANSCRIPT, notification(wf.taskId, "completed"));
      files.fire();
      await settle(TASK_TTL_MS * 2);
      expect(emitted).toEqual([]);
      expect(tracker.end(SESSION, wf.taskId, { status: "completed" })).toBeNull();
    });

    it("refuses a transcript directory outside the store, and still renews and ends", async () => {
      files.put("/elsewhere/wf/journal.jsonl", '{"type":"started","agentId":"a1"}\n');
      tracker.open({ ...wf, workflow: { ...wf.workflow, transcriptDir: "/elsewhere/wf" } });
      await settle(TASK_TTL_MS / 2);
      expect(emitted).toHaveLength(1);
      expect(expectValid(emitted[0]).workflow_run).toMatchObject({ progress: { label: "drafts" } });
      expect(emitted[0].aoe.workflow_run?.progress).toEqual({ label: "drafts" });
      expect(emitted[0].aoe).not.toHaveProperty("background_task");
      const ended = tracker.end(SESSION, wf.taskId, { status: "completed" })!;
      expect(expectValid(ended)).toMatchObject({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(ended.aoe).toEqual({ workflow_run: { id: "wf_1", state: "ended" } });
    });
  });

  describe("stops following", () => {
    it("dispose clears every timer and watcher, and emits nothing", async () => {
      tracker.open(launch);
      files.put(`${STORE}/projects/-enc/other.jsonl`, "");
      tracker.open({ ...launch, sessionId: "other", taskId: "t-9" });
      await settle();
      expect(files.listeners.size).toBe(2);
      tracker.dispose();
      expect(files.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      await settle(TASK_TTL_MS * 3);
      expect(emitted).toEqual([]);
    });

    it("a failing emit does not escape a timer", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const failing = new Tracker({ files, emit: () => { throw new Error("proxy is not running"); } });
      failing.open(launch);
      await settle(TASK_TTL_MS / 2);
      expect(spy).toHaveBeenCalled();
      failing.dispose();
      spy.mockRestore();
    });
  });
});
