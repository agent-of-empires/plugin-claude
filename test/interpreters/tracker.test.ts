import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_OPEN, Tracker, TASK_TTL_MS } from "../../src/interpreters/tracker";
import type { Emission } from "../../src/proxy-sdk/index";
import { FakeFiles, STORE, expectValid, notification, settle } from "./fakes";

const SESSION = "sess-1";
const TRANSCRIPT = `${STORE}/projects/-enc/${SESSION}.jsonl`;
const DIR = `${STORE}/projects/-enc/${SESSION}/subagents/workflows/wf_1`;

describe("Tracker", () => {
  let files: FakeFiles;
  let emitted: Emission[];
  let tracker: Tracker;
  const launch = { sessionId: SESSION, rootSessionId: SESSION, taskId: "t-1", toolCallId: "toolu_1" };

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

  it("a watch taken over by another tool call ends only on the new one's timeout", async () => {
    tracker.open({ ...launch, watch: { timeoutMs: 1000 } });
    tracker.open({ ...launch, toolCallId: "toolu_2", watch: { timeoutMs: 5000 } });
    await settle(4999);
    expect(emitted).toEqual([]);
    await settle(1);
    expect(emitted.map((e) => e.aoe)).toEqual([{ background_task: { id: "toolu_2", state: "ended", status: "stopped" } }]);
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
    expect(tracker.end(SESSION, "t-1", { status: "stopped" })).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a task that already ended in the transcript ends at once (replayed launch)", async () => {
    files.put(TRANSCRIPT, notification("t-1", "completed"));
    tracker.open(launch);
    await settle();
    expect(emitted.map((e) => e.aoe.background_task)).toEqual([{ id: "t-1", state: "ended", status: "completed" }]);
  });

  it("ends only the task id of a Bash whose transcript cannot be found, after the started frame", async () => {
    files.contents.clear();
    tracker.open({ ...launch, monitor: true });
    expect(emitted).toEqual([]);
    await settle();
    expect(emitted).toHaveLength(1);
    expect(expectValid(emitted[0]).background_task).toEqual({ id: "t-1", state: "ended" });
    await settle(TASK_TTL_MS * 2);
    expect(emitted).toHaveLength(1);
    expect(tracker.end(SESSION, "t-1", { status: "stopped" })).toEqual([]);
  });

  it("ignores a launch beyond MAX_OPEN, with no emission and no tailer, until an end frees a slot", async () => {
    for (let i = 0; i < MAX_OPEN; i += 1) {
      expect(tracker.open({ ...launch, taskId: `t-${i}` })).not.toBeNull();
    }
    await settle();
    const tailers = files.listeners.size;
    expect(tracker.open({ ...launch, taskId: "extra" })).toBeNull();
    tracker.open({ ...launch, taskId: "watch", watch: {} });
    expect(tracker.end(SESSION, "watch", { status: "stopped" })).toEqual([]);
    await settle();
    expect(files.listeners.size).toBe(tailers);
    expect(emitted).toEqual([]);
    // Renewing one that is open is not a new launch.
    expect(tracker.open({ ...launch, taskId: "t-0" })).not.toBeNull();
    expect(tracker.end(SESSION, "t-0", { status: "stopped" })).toHaveLength(1);
    expect(tracker.open({ ...launch, taskId: "extra" })).not.toBeNull();
  });

  it("keeps a released task released on a duplicate launch, and drops the oldest ones only to fit a new one", async () => {
    for (let i = 0; i < MAX_OPEN; i += 1) {
      tracker.open({ ...launch, sessionId: i === 0 ? "child" : SESSION, taskId: `t-${i}` });
    }
    const workflow = { ...launch, taskId: "wf", workflow: { runId: "wf_1", name: "w", transcriptDir: DIR } };
    expect(tracker.releaseSession("child")).toHaveLength(1);
    expect(tracker.open({ ...launch, sessionId: "child", taskId: "t-0" })).toBeNull();
    await settle(TASK_TTL_MS);
    expect(emitted.filter((e) => e.aoe.background_task?.id === "t-0")).toEqual([]);

    expect(tracker.open(workflow)).toBeNull();
    expect(tracker.open({ ...launch, taskId: "extra" })).not.toBeNull();
    expect(tracker.end("child", "t-0", { status: "stopped" })).toEqual([]);

    expect(tracker.releaseSession(SESSION)).toHaveLength(MAX_OPEN);
    expect(tracker.open(workflow)).not.toBeNull();
    expect(["t-1", "t-2", "t-3"].map((id) => tracker.end(SESSION, id, { status: "stopped" }).length)).toEqual([0, 0, 1]);
  });

  it("a released task whose transcript cannot be found keeps no slot and still ends when stopped", async () => {
    files.contents.clear();
    tracker.open(launch);
    tracker.releaseSession(SESSION);
    await settle();
    for (let i = 0; i < MAX_OPEN; i += 1) {
      expect(tracker.open({ ...launch, taskId: `n-${i}` })).not.toBeNull();
    }
    expect(tracker.open({ ...launch, taskId: "extra" })).toBeNull();
    expect(tracker.end(SESSION, "t-1", { status: "stopped" })).toHaveLength(1);
  });

  it("a watch whose transcript cannot be found frees its slot, and still ends when stopped", async () => {
    files.contents.clear();
    for (let i = 0; i < MAX_OPEN; i += 1) {
      tracker.open({ ...launch, taskId: `w-${i}`, watch: {} });
    }
    expect(tracker.open({ ...launch, taskId: "early" })).toBeNull();
    await settle();
    expect(tracker.open({ ...launch, taskId: "late" })).not.toBeNull();
    expect(tracker.end(SESSION, "w-0", { status: "stopped" }).map((e) => e.aoe)).toEqual([{ background_task: { id: "toolu_1", state: "ended", status: "stopped" } }]);
  });

  it("preserves the two tracking slots of a workflow at MAX_OPEN", () => {
    for (let i = 0; i < MAX_OPEN - 1; i += 1) {
      tracker.open({ ...launch, taskId: `t-${i}` });
    }
    expect(tracker.open({ ...launch, taskId: "wf", workflow: { runId: "wf_1", name: "w", transcriptDir: DIR } })).toBeNull();
    expect(tracker.open({ ...launch, taskId: "plain" })).not.toBeNull();
    expect(tracker.end(SESSION, "t-0", {})).toHaveLength(1);
    expect(tracker.end(SESSION, "t-1", {})).toHaveLength(1);
    expect(tracker.open({ ...launch, taskId: "wf", workflow: { runId: "wf_1", name: "w", transcriptDir: DIR } })).not.toBeNull();
    expect(tracker.open({ ...launch, taskId: "extra" })).toBeNull();
    expect(tracker.end(SESSION, "wf", {})).toHaveLength(1);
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
    expect(stopped).toHaveLength(1);
    expect(expectValid(stopped[0])).toMatchObject({ background_task: { id: "t-1", state: "ended", status: "stopped" } });
    expect(tracker.end(SESSION, "t-1", { status: "stopped" })).toEqual([]);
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
      expect(tracker.end(SESSION, wf.taskId, { status: "completed" })).toEqual([]);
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
      const stopped = tracker.end(SESSION, wf.taskId, { status: "stopped" });
      expect(stopped).toHaveLength(1);
      expect(expectValid(stopped[0])).toMatchObject({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(stopped[0].aoe).toEqual({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(stopped[0].update).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "toolu_1" });
      files.append(TRANSCRIPT, notification(wf.taskId, "completed"));
      files.fire();
      await settle(TASK_TTL_MS * 2);
      expect(emitted).toEqual([]);
      expect(tracker.end(SESSION, wf.taskId, { status: "completed" })).toEqual([]);
    });

    it("refuses a transcript directory outside the store, and still renews and ends", async () => {
      files.put("/elsewhere/wf/journal.jsonl", '{"type":"started","agentId":"a1"}\n');
      tracker.open({ ...wf, workflow: { ...wf.workflow, transcriptDir: "/elsewhere/wf" } });
      await settle(TASK_TTL_MS / 2);
      expect(emitted).toHaveLength(1);
      expect(expectValid(emitted[0]).workflow_run).toMatchObject({ progress: { label: "drafts" } });
      expect(emitted[0].aoe.workflow_run?.progress).toEqual({ label: "drafts" });
      expect(emitted[0].aoe).not.toHaveProperty("background_task");
      const ended = tracker.end(SESSION, wf.taskId, { status: "completed" });
      expect(ended).toHaveLength(1);
      expect(expectValid(ended[0])).toMatchObject({ workflow_run: { id: "wf_1", state: "ended" } });
      expect(ended[0].aoe).toEqual({ workflow_run: { id: "wf_1", state: "ended" } });
    });
  });

  describe("stops following", () => {
    it("dispose clears every timer and watcher, and emits nothing", async () => {
      tracker.open(launch);
      files.put(`${STORE}/projects/-enc/other.jsonl`, "");
      tracker.open({ ...launch, sessionId: "other", rootSessionId: "other", taskId: "t-9" });
      tracker.open({ ...launch, taskId: "watch", watch: { timeoutMs: TASK_TTL_MS } });
      await settle();
      expect(files.listeners.size).toBe(3);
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
