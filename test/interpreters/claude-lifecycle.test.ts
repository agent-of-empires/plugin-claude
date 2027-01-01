// Fixtures ported from core's raw_input.rs and update_events.rs tests. Each case notes the core event it yields.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeLifecycle } from "../../src/interpreters/claude-lifecycle";
import { LoadWindow } from "../../src/interpreters/load-window";
import { Tracker } from "../../src/interpreters/tracker";
import type { Emission, Frame } from "../../src/proxy-sdk/index";
import { FakeFiles, STORE, emissionsOf, expectValid, notification, settle } from "./fakes";

const SESSION = "sess-1";
const NOW = Date.parse("2026-12-19T10:00:00Z");
const CARRIER = (toolCallId: string) => ({ sessionUpdate: "tool_call_update", toolCallId });

const frame = (update: Record<string, unknown>, sessionId = SESSION, method = "session/update"): Frame => {
  const value = { jsonrpc: "2.0", method, params: { sessionId, update } };
  return { value, raw: Buffer.from(JSON.stringify(value)) };
};
const metadata = (toolCallId: string, toolName: string, toolResponse: unknown, extra: Record<string, unknown> = {}) =>
  frame({ sessionUpdate: "tool_call_update", toolCallId, _meta: { claudeCode: { toolName, toolResponse } }, ...extra });
const call = (toolCallId: string, title: string, rawInput?: unknown) => frame({ sessionUpdate: "tool_call", toolCallId, title, ...(rawInput !== undefined && { rawInput }) });
const retitled = (toolCallId: string, rawInput: unknown, title?: string) =>
  frame({ sessionUpdate: "tool_call_update", toolCallId, rawInput, ...(title && { title }) });

describe("claude lifecycle interpreter", () => {
  let files: FakeFiles;
  let tracker: Tracker;
  let emitted: Emission[];
  let interpret: ReturnType<typeof createClaudeLifecycle>;
  const only = (f: Frame): Emission => {
    const out = emissionsOf(interpret(f));
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe(SESSION);
    return out[0];
  };

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeFiles();
    files.put(`${STORE}/projects/-enc/${SESSION}.jsonl`, "");
    emitted = [];
    tracker = new Tracker({ files, emit: (e) => emitted.push(e) });
    interpret = createClaudeLifecycle(tracker, () => NOW);
  });
  afterEach(() => {
    tracker.dispose();
    vi.useRealTimers();
  });

  describe("background Bash (core: background_command_launch_arms_badge, background_bash_launch_arms_monitor_badge...)", () => {
    const bg = { stdout: "", backgroundTaskId: "byiee4aex" };

    it("starts a background task and arms the monitor badge (BackgroundTaskStarted + MonitorArmed{None})", () => {
      const e = only(metadata("tc-1", "Bash", bg));
      expect(e.update).toEqual(CARRIER("tc-1"));
      expect(expectValid(e)).toMatchObject({ background_task: { id: "byiee4aex", state: "started", ttl_ms: 60_000 }, monitor: { description: null } });
    });

    it("emits nothing for another tool, a foreground command, or a blank id", () => {
      expect(interpret(metadata("tc-1", "Read", bg))).toEqual([]);
      expect(interpret(metadata("tc-1", "Bash", { stdout: "ok" }))).toEqual([]);
      expect(interpret(metadata("tc-1", "Bash", { backgroundTaskId: "" }))).toEqual([]);
      expect(interpret(metadata("tc-1", "Bash", { backgroundTaskId: 7 }))).toEqual([]);
      expect(interpret(metadata("tc-1", "Bash", { backgroundTaskId: " " }))).toEqual([]);
    });

    it("reads only metadata-only updates (update_events.rs:640-660)", () => {
      const extras: Array<Record<string, unknown>> = [
        { title: "Bash" },
        { rawInput: { command: "sleep 1" } },
        { status: "completed" },
        { status: "failed" },
        { status: "in_progress" },
        { content: [{ type: "content", content: { type: "text", text: "out" } }] },
      ];
      for (const extra of extras) {
        expect(interpret(metadata("tc-1", "Bash", bg, extra)), JSON.stringify(extra)).toEqual([]);
      }
      expect(interpret(metadata("tc-2", "Bash", bg, { status: "pending", content: [], rawInput: null }))).toHaveLength(1);
      // Only an update is read: the same meta on the initial tool call is not.
      expect(interpret(frame({ sessionUpdate: "tool_call", toolCallId: "tc-3", _meta: { claudeCode: { toolName: "Bash", toolResponse: bg } } }))).toEqual([]);
    });
  });

  describe("TaskStop (core: task_stop_ends_the_task)", () => {
    const stopped = { message: "Successfully stopped task: b21uzuute (cargo check)", task_id: "b21uzuute" };

    it("ends an open task as stopped, and its wait by tool call id (BackgroundTaskFinished{Stopped})", () => {
      only(metadata("tc-1", "Bash", { backgroundTaskId: "b21uzuute" }));
      const out = emissionsOf(interpret(metadata("tc-2", "TaskStop", stopped)));
      expect(out.map((e) => e.update)).toEqual([CARRIER("tc-1"), CARRIER("tc-1")]);
      expect(out.map(expectValid)).toMatchObject([
        { background_task: { id: "b21uzuute", state: "ended", status: "stopped" } },
        { background_task: { id: "tc-1", state: "ended", status: "stopped" } },
      ]);
      // The tracker holds nothing now: a second stop would be an end without a start.
      expect(interpret(metadata("tc-3", "TaskStop", stopped))).toEqual([]);
    });

    it("emits nothing for a task it does not hold (an end needs its start)", () => {
      expect(interpret(metadata("tc-2", "TaskStop", stopped))).toEqual([]);
    });

    it("emits nothing for the negatives", () => {
      only(metadata("tc-1", "Bash", { backgroundTaskId: "b21uzuute" }));
      expect(interpret(metadata("tc-2", "Bash", stopped))).toEqual([]);
      expect(interpret(metadata("tc-2", "TaskStop", { message: "No task found", task_id: "b21uzuute" }))).toEqual([]);
      expect(interpret(metadata("tc-2", "TaskStop", { message: "Successfully stopped task: x" }))).toEqual([]);
      expect(interpret(metadata("tc-2", "TaskStop", { task_id: "b21uzuute" }))).toEqual([]);
      expect(interpret(metadata("tc-2", "TaskStop", { ...stopped, task_id: " " }))).toEqual([]);
    });
  });

  describe("Workflow", () => {
    // Trimmed from a real claude-agent-acp 0.96 launch result.
    const launched = {
      status: "async_launched",
      taskId: "wfgxmundi",
      taskType: "local_workflow",
      workflowName: "acp-0991-issue-drafts",
      runId: "wf_c10b3836-59f",
      summary: "Draft and verify 5 issues",
      transcriptDir: `${STORE}/projects/p/s/subagents/workflows/wf_c10b3836-59f`,
    };
    const without = (key: string) => Object.fromEntries(Object.entries(launched).filter(([k]) => k !== key));

    it("starts exactly one run, not a second background shell", () => {
      const e = only(metadata("toolu_1", "Workflow", launched));
      expect(e.update).toEqual(CARRIER("toolu_1"));
      expect(expectValid(e)).toMatchObject({
        workflow_run: { id: "wf_c10b3836-59f", state: "started", ttl_ms: 60_000, progress: { label: "acp-0991-issue-drafts" } },
      });
      expect(e.aoe).not.toHaveProperty("background_task");
    });

    it("stops a workflow by its local task id, on the original launching call", () => {
      only(metadata("toolu_1", "Workflow", launched));
      const stop = { task_id: launched.taskId, message: "Successfully stopped task: wfgxmundi" };
      const e = only(metadata("toolu_2", "TaskStop", stop));
      expect(e.update).toEqual(CARRIER("toolu_1"));
      expect(expectValid(e)).toMatchObject({ workflow_run: { id: launched.runId, state: "ended" } });
      expect(e.aoe).toEqual({ workflow_run: { id: launched.runId, state: "ended" } });
      expect(interpret(metadata("toolu_3", "TaskStop", stop))).toEqual([]);
    });

    it("labels an unnamed run Workflow", () => {
      expect(only(metadata("toolu_1", "Workflow", without("workflowName"))).aoe.workflow_run?.progress).toEqual({ label: "Workflow" });
    });

    it("emits nothing for the negatives", () => {
      expect(interpret(metadata("toolu_1", "Workflow", without("taskId")))).toEqual([]);
      expect(interpret(metadata("toolu_1", "Workflow", without("runId")))).toEqual([]);
      expect(interpret(metadata("toolu_1", "Workflow", { ...launched, taskId: " " }))).toEqual([]);
      expect(interpret(metadata("toolu_1", "Workflow", { ...launched, runId: " " }))).toEqual([]);
      expect(interpret(metadata("toolu_1", "Workflow", without("status")))).toEqual([]);
      expect(interpret(frame({ sessionUpdate: "tool_call_update", _meta: { claudeCode: { toolName: "Workflow", toolResponse: launched } } }))).toEqual([]);
    });
  });

  describe("ScheduleWakeup (core: wake_and_monitor_tools_emit_from_updates)", () => {
    const args = { delaySeconds: 600, prompt: "Wake-up fired. Confirm.", reason: "Test 10-minute wake-up card countdown" };

    it("schedules a wakeup at now plus the delay, from args on the update (WakeupScheduled)", () => {
      const e = only(retitled("toolu_test", args, "ScheduleWakeup"));
      expect(e.update).toEqual(CARRIER("toolu_test"));
      expect(expectValid(e)).toMatchObject({ wakeup: { at: "2026-12-19T10:10:00.000Z", reason: "Test 10-minute wake-up card countdown" } });
    });

    it("reads the args from the tool call itself, and a numeric string delay", () => {
      expect(only(call("c", "ScheduleWakeup", { delaySeconds: "90.5" })).aoe.wakeup).toEqual({ at: "2026-12-19T10:01:30.500Z", reason: null });
    });

    it("emits nothing without a usable delay", () => {
      for (const raw of [{}, { delaySeconds: "soon" }, { delaySeconds: "" }, { delaySeconds: "Infinity" }, { delaySeconds: -1 }, { delaySeconds: null }, { delaySeconds: "1e999" }]) {
        expect(interpret(retitled("t", raw, "ScheduleWakeup")), JSON.stringify(raw)).toEqual([]);
      }
      expect(interpret(call("t", "ScheduleWakeup"))).toEqual([]);
      expect(interpret(call("t", "ScheduleWakeup", { delaySeconds: 0 }))).toHaveLength(1);
    });

    it("covers the wait with a lease until the latest wake time", () => {
      let clock = NOW;
      interpret = createClaudeLifecycle(tracker, () => clock);
      const lease = (id: string, delaySeconds: number, sessionId = SESSION) => {
        const out = interpret(frame({ sessionUpdate: "tool_call", toolCallId: id, title: "ScheduleWakeup", rawInput: { delaySeconds } }, sessionId));
        expect(out).toHaveLength(1);
        return expectValid(out[0]).lease;
      };
      const held = (ttl_ms: number, sessionId = SESSION) => ({ id: `wakeup:${sessionId}`, kind: "task", op: "acquire", ttl_ms });
      expect(lease("a", 600)).toEqual(held(600_000));
      clock += 60_000;
      // A shorter wake does not shorten the cover, and another session has its own.
      expect(lease("b", 60)).toEqual(held(540_000));
      expect(lease("c", 60, "other")).toEqual(held(60_000, "other"));
      expect(lease("d", 1200)).toEqual(held(1_200_000));
      clock += 1_200_001;
      expect(lease("e", 0)).toEqual(held(1));
      expect(lease("f", 0.0005)).toEqual(held(1));
      expect(lease("g", 3600)).toEqual(held(3_600_000));
      // A clock set back must not push the ttl past the lease maximum, which would end the proxy.
      clock -= 60_000;
      expect(lease("h", 5)).toEqual(held(3_600_000));
    });

    it("releases the lease when a stop call succeeds, not before", () => {
      const stop = (id: string) => interpret(call(id, "ScheduleWakeup", { stop: true }));
      const update = (id: string, status: string) => interpret(frame({ sessionUpdate: "tool_call_update", toolCallId: id, status })).map((e) => expectValid(e).lease);
      const release = { id: `wakeup:${SESSION}`, kind: "task", op: "release" };
      const held = (ttl_ms: number) => ({ id: `wakeup:${SESSION}`, kind: "task", op: "acquire", ttl_ms });

      // Nothing to cancel.
      expect(stop("s0")).toEqual([]);
      expect(update("s0", "completed")).toEqual([]);

      only(call("a", "ScheduleWakeup", { delaySeconds: 600 }));
      expect(stop("s1")).toEqual([]);
      expect(update("s1", "failed")).toEqual([]);
      expect(update("s1", "completed")).toEqual([]);

      expect(stop("s2")).toEqual([]);
      // A wake set after the stop was asked stays, also when the stop's args come again.
      expect(only(call("b", "ScheduleWakeup", { delaySeconds: 60 })).aoe.lease?.ttl_ms).toBe(600_000);
      expect(stop("s2")).toEqual([]);
      expect(update("s2", "completed")).toEqual([held(60_000)]);
      expect(update("s2", "completed")).toEqual([]);

      expect(stop("s3")).toEqual([]);
      expect(update("s3", "completed")).toEqual([release]);
    });

    it("keeps every live wake in the lease, however many follow", () => {
      only(call("long", "ScheduleWakeup", { delaySeconds: 3600 }));
      for (let i = 0; i < 600; i++) {
        interpret(call(`t${i}`, "ScheduleWakeup", { delaySeconds: 1 }));
      }
      expect(only(call("last", "ScheduleWakeup", { delaySeconds: 1 })).aoe.lease?.ttl_ms).toBe(3_600_000);
    });

    it("releases the lease as soon as a prompt opens or ends", () => {
      const sent: Emission[] = [];
      const live = new Tracker({ files, emit: (e) => sent.push(e) });
      const window = new LoadWindow();
      interpret = createClaudeLifecycle(live, () => NOW, window);
      const prompt = (id: number, sessionId = SESSION) => window.onClientLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId, prompt: [] } }));
      const answer = (id: number) => {
        const value = { jsonrpc: "2.0", id, result: { stopReason: "end_turn" } };
        expect(interpret({ value, raw: Buffer.from(JSON.stringify(value)) })).toEqual([]);
      };
      const wake = (id: string, ttl_ms: number, delaySeconds = 600) => expect(only(call(id, "ScheduleWakeup", { delaySeconds })).aoe.lease).toEqual({ id: `wakeup:${SESSION}`, kind: "task", op: "acquire", ttl_ms });
      const released = () => sent.splice(0).map((e) => {
        // Core starts a turn on a plain update that arrives after the prompt has ended.
        expect(e.update.sessionUpdate).toBe("agent_message_chunk");
        expect(e.aoe.ephemeral).toBe(true);
        return expectValid(e).lease;
      });
      const release = { id: `wakeup:${SESSION}`, kind: "task", op: "release" };

      // Set in a prompt: held until that prompt ends, with core's 30 minutes after the wake time.
      prompt(1);
      wake("a0", 3_600_000, 3000);
      expect(interpret(call("s", "ScheduleWakeup", { stop: true }))).toEqual([]);
      expect(interpret(frame({ sessionUpdate: "tool_call_update", toolCallId: "s", status: "completed" }))).toHaveLength(1);
      wake("a", 2_400_000);
      answer(99);
      expect(released()).toEqual([]);
      answer(1);
      expect(released()).toEqual([release]);

      // Set in a turn nobody prompted: held until the session's next prompt opens, with no agent frame needed.
      wake("b", 600_000);
      answer(98);
      prompt(2, "other");
      expect(released()).toEqual([]);
      prompt(3);
      expect(released()).toEqual([release]);
      answer(3);
      expect(released()).toEqual([]);
      live.dispose();
    });

    it("renews the lease of a wake in an open prompt that needs more than an hour", () => {
      vi.setSystemTime(NOW);
      const sent: Emission[] = [];
      const live = new Tracker({ files, emit: (e) => sent.push(e) });
      const window = new LoadWindow();
      interpret = createClaudeLifecycle(live, Date.now, window);
      const prompt = (id: number) => window.onClientLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: SESSION, prompt: [] } }));
      const acquired = { id: `wakeup:${SESSION}`, kind: "task", op: "acquire", ttl_ms: 3_600_000 };
      prompt(1);
      expect(only(call("a", "ScheduleWakeup", { delaySeconds: 3600 })).aoe.lease).toEqual(acquired);
      vi.advanceTimersByTime(1_799_999);
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(sent.splice(0).map((e) => expectValid(e))).toMatchObject([{ ephemeral: true, lease: acquired }]);
      vi.advanceTimersByTime(7_200_000);
      expect(sent).toEqual([]);

      // A lease that was released is not taken again.
      only(call("b", "ScheduleWakeup", { delaySeconds: 3600 }));
      only(call("c", "ScheduleWakeup", { delaySeconds: 3600 }));
      vi.advanceTimersByTime(1_800_000);
      expect(sent.splice(0)).toHaveLength(1);
      only(call("d", "ScheduleWakeup", { delaySeconds: 3600 }));
      prompt(2);
      expect(sent.splice(0).map((e) => expectValid(e).lease)).toMatchObject([{ op: "release" }]);
      vi.advanceTimersByTime(7_200_000);
      expect(sent).toEqual([]);

      // Nor is one whose interpreters are disposed.
      only(call("e", "ScheduleWakeup", { delaySeconds: 3600 }));
      expect(vi.getTimerCount()).toBe(1);
      live.dispose();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("drops a failed call's wake from the lease", () => {
      const failed = (id: string, extra = {}) => interpret(frame({ sessionUpdate: "tool_call_update", toolCallId: id, status: "failed", ...extra }));
      only(call("a", "ScheduleWakeup", { delaySeconds: 600 }));
      only(call("b", "ScheduleWakeup", { delaySeconds: 60 }));
      expect(failed("other")).toEqual([]);
      expect(failed("a").map((e) => expectValid(e).lease)).toEqual([{ id: `wakeup:${SESSION}`, kind: "task", op: "acquire", ttl_ms: 60_000 }]);
      expect(failed("b").map((e) => expectValid(e).lease)).toEqual([{ id: `wakeup:${SESSION}`, kind: "task", op: "release" }]);
      expect(failed("b")).toEqual([]);
      expect(failed("c", { title: "ScheduleWakeup", rawInput: { delaySeconds: 60 } })).toEqual([]);
    });

    it("cuts a longer delay to an hour (core: a_wakeup_delay_is_cut_to_an_hour)", () => {
      for (const delaySeconds of [3601, 1e20, "7200"]) {
        const e = only(call(`t${delaySeconds}`, "ScheduleWakeup", { delaySeconds }));
        expect(e.aoe.wakeup?.at).toBe("2026-12-19T11:00:00.000Z");
        expect(e.aoe.lease?.ttl_ms).toBe(3_600_000);
      }
    });

    it("rejects a long malformed delay in linear time and still accepts every numeric form", () => {
      const start = performance.now();
      expect(interpret(call("t", "ScheduleWakeup", { delaySeconds: `${"9".repeat(50000)}x` }))).toEqual([]);
      expect(performance.now() - start).toBeLessThan(500);
      for (const delaySeconds of ["600", "1.5", ".5", "1e2", "5."]) {
        expect(interpret(call(`t${delaySeconds}`, "ScheduleWakeup", { delaySeconds })), delaySeconds).toHaveLength(1);
      }
    });

    it("emits nothing for an invalid delay and does not mark the call armed", () => {
      expect(interpret(call("t1", "ScheduleWakeup", { delaySeconds: "soon" }))).toEqual([]);
      expect(only(retitled("t1", args)).aoe.wakeup?.at).toBe("2026-12-19T10:10:00.000Z");
    });

    it("takes the title from the initial tool call when the update has none, and arms once per call", () => {
      expect(interpret(call("t1", "ScheduleWakeup", {}))).toEqual([]);
      expect(only(retitled("t1", args)).aoe.wakeup?.at).toBe("2026-12-19T10:10:00.000Z");
      expect(interpret(retitled("t1", args, "ScheduleWakeup"))).toEqual([]);
      expect(interpret(retitled("t2", args))).toEqual([]);
    });
  });

  describe("Monitor (core: wake_and_monitor_tools_emit_from_updates, restored_title_arms_monitor...)", () => {
    it("arms from the description (MonitorArmed{description})", () => {
      const e = only(retitled("m1", { command: "until cargo clippy; do sleep 5; done", description: "clippy passes" }, "Monitor"));
      expect(e.update).toEqual(CARRIER("m1"));
      expect(expectValid(e)).toMatchObject({ monitor: { description: "clippy passes" } });
    });

    it("arms from a command alone, with no description", () => {
      expect(only(retitled("m1", { command: "sleep 9" }, "Monitor")).aoe.monitor).toEqual({ description: null });
    });

    it("ignores the initial empty args", () => {
      expect(interpret(call("m1", "Monitor", {}))).toEqual([]);
      expect(interpret(retitled("m1", {}, "Monitor"))).toEqual([]);
      expect(interpret(call("m1", "Monitor"))).toEqual([]);
    });

    it("takes the title from the initial tool call (restored title)", () => {
      interpret(call("m2", "Monitor", {}));
      expect(only(retitled("m2", { command: "sleep 9", description: "wait" })).aoe.monitor).toEqual({ description: "wait" });
      expect(interpret(retitled("m2", { command: "sleep 9", description: "wait" }))).toEqual([]);
    });

    const TIMEOUT_MS = 90_000;
    const QUIET_MS = 40_000;
    const result = (response: Record<string, unknown> = {}, toolCallId = "m1") =>
      metadata(toolCallId, "Monitor", { taskId: "b-mon", timeoutMs: TIMEOUT_MS, persistent: false, ...response });
    const stop = (taskId = "b-mon") => emissionsOf(interpret(metadata("s1", "TaskStop", { task_id: taskId, message: `Successfully stopped task: ${taskId}` })));
    const exit = async (status: string, taskId = "b-mon", toolCallId = "m1") => {
      files.append(`${STORE}/projects/-enc/${SESSION}.jsonl`, notification(taskId, status, undefined, toolCallId));
      files.fire();
      await settle(100);
    };
    const ended = (status: string, toolCallId = "m1") => ({ sessionId: SESSION, update: CARRIER(toolCallId), aoe: { background_task: { id: toolCallId, state: "ended", status } } });
    const ends = () => {
      emitted.forEach((e) => expectValid(e));
      return emitted;
    };

    it.each([
      ["a completed exit", "completed", () => exit("completed")],
      ["a failed exit", "failed", () => exit("failed")],
      ["TaskStop", "stopped", async () => void emitted.push(...stop())],
      [
        "its timeout, counted from the result",
        "stopped",
        async () => {
          await settle(TIMEOUT_MS - QUIET_MS - 1);
          expect(emitted).toEqual([]);
          await settle(1);
        },
      ],
    ])("ends a Monitor's wait once, by tool call id, on %s", async (_name, status, end) => {
      only(retitled("m1", { command: "sleep 9" }, "Monitor"));
      await settle(10_000);
      expect(interpret(result())).toEqual([]);
      await settle(QUIET_MS);
      expect(interpret(result())).toEqual([]);
      expect(emitted).toEqual([]);
      await end();
      expect(ends()).toEqual([ended(status)]);

      await exit("failed");
      expect(stop()).toEqual([]);
      await settle(TIMEOUT_MS);
      expect(ends()).toEqual([ended(status)]);
    });

    it.each([
      ["0 (persistent)", 0],
      ["missing", undefined],
      ["a string", "5000"],
      ["negative", -1],
      ["fractional", 1.5],
      ["too large for a timer", 2 ** 31],
    ])("sets no timeout when timeoutMs is %s, and still ends on exit and TaskStop", async (_name, timeoutMs) => {
      interpret(result({ taskId: "b-exit", timeoutMs }, "m-exit"));
      interpret(result({ taskId: "b-stop", timeoutMs }, "m-stop"));
      await settle(3_600_000);
      expect(emitted).toEqual([]);
      await exit("completed", "b-exit", "m-exit");
      emitted.push(...stop("b-stop"));
      expect(ends()).toEqual([ended("completed", "m-exit"), ended("stopped", "m-stop")]);
    });

    it("does not report a Monitor ended when its transcript is not found, and still ends it on TaskStop or timeout", async () => {
      files.contents.clear();
      interpret(result({ taskId: "b-stop" }, "m-stop"));
      interpret(result({ taskId: "b-time" }, "m-time"));
      await settle(TIMEOUT_MS - 1);
      expect(emitted).toEqual([]);
      emitted.push(...stop("b-stop"));
      await settle(1);
      expect(ends()).toEqual([ended("stopped", "m-stop"), ended("stopped", "m-time")]);
    });

    it("tracks only a result with a usable taskId", async () => {
      for (const taskId of [undefined, " ", 7]) {
        expect(interpret(result({ taskId }, "m-bad"))).toEqual([]);
      }
      await settle();
      expect(files.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      interpret(result());
      await settle(TIMEOUT_MS);
      expect(ends()).toEqual([ended("stopped")]);
    });
  });

  it("ignores everything else", () => {
    expect(interpret(frame({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }))).toEqual([]);
    expect(interpret(frame({ sessionUpdate: "tool_call", toolCallId: "t", title: "Read" }))).toEqual([]);
    expect(interpret(frame({ sessionUpdate: "tool_call_update", toolCallId: "t", title: "Other", rawInput: { delaySeconds: 5 } }))).toEqual([]);
    expect(interpret(frame({ sessionUpdate: "tool_call_update", toolCallId: "t" }, ""))).toEqual([]);
    expect(interpret(frame({ sessionUpdate: "tool_call_update", toolCallId: "t" }, SESSION, "session/request_permission"))).toEqual([]);
    const response = { jsonrpc: "2.0", id: 1, result: {} };
    expect(interpret({ value: response, raw: Buffer.from(JSON.stringify(response)) })).toEqual([]);
  });

  it("a Bash launch starts the tailer, which ends the task and its wait from the transcript", async () => {
    interpret(metadata("toolu_1", "Bash", { backgroundTaskId: "t-1" }));
    files.append(`${STORE}/projects/-enc/${SESSION}.jsonl`, notification("t-1", "completed", "done (exit code 0)"));
    await settle(100);
    expect(emitted.map((e) => e.update)).toEqual([CARRIER("toolu_1"), CARRIER("toolu_1")]);
    expect(emitted.map(expectValid)).toMatchObject([
      { background_task: { id: "t-1", state: "ended", status: "completed", exit_code: 0 } },
      { background_task: { id: "toolu_1", state: "ended", status: "completed" } },
    ]);
  });

  describe("a subagent's session (its task ends are in the root's transcript)", () => {
    const spawned = (child: string, parent: string) => frame({ sessionUpdate: "subagent_update", sessionId: child, state: { state: "running" } }, parent);
    const launch = (sessionId: string, toolName = "Bash", toolResponse: Record<string, unknown> = { backgroundTaskId: "t-1" }) =>
      frame({ sessionUpdate: "tool_call_update", toolCallId: "toolu_1", _meta: { claudeCode: { toolName, toolResponse } } }, sessionId);
    const idle = (child: string, parent: string, stopReason?: string) =>
      emissionsOf(interpret(frame({ sessionUpdate: "subagent_update", sessionId: child, state: { state: "idle", ...(stopReason && { stopReason }) } }, parent)));
    const record = async (line: string) => {
      files.append(`${STORE}/projects/-enc/${SESSION}.jsonl`, line);
      files.fire();
      await settle(100);
    };
    const agentResult = (status: string, agentId = "child") => `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), toolUseResult: { agentId, status } })}\n`;
    const taskEnd = { background_task: { id: "t-1", state: "ended", status: "stopped" } };
    beforeEach(() => {
      interpret = createClaudeLifecycle(tracker);
    });
    const waitEnd = { background_task: { id: "toolu_1", state: "ended", status: "stopped" } };

    it.each([
      ["a child", "child", [spawned("child", SESSION)]],
      ["a child of a child", "grandchild", [spawned("child", SESSION), spawned("grandchild", "child")]],
    ])("ends a task of %s on the main session", async (_name, sessionId, announced) => {
      announced.forEach((f) => expect(interpret(f)).toEqual([]));
      expect(interpret(launch(sessionId))).toHaveLength(1);
      await settle(100);
      expect(emitted).toEqual([]);

      await record(notification("t-1", "completed"));
      expect(emitted.map((e) => e.sessionId)).toEqual([SESSION, SESSION]);
      expect(emitted.map(expectValid)).toMatchObject([
        { background_task: { id: "t-1", state: "ended", status: "completed" } },
        { background_task: { id: "toolu_1", state: "ended", status: "completed" } },
      ]);
    });

    it.each([
      ["Monitor", { taskId: "t-1" }, { background_task: { id: "toolu_1", state: "ended", status: "completed" } }],
      ["Workflow", { status: "async_launched", taskId: "t-1", runId: "run-1", transcriptDir: "" }, { workflow_run: { id: "run-1", state: "ended" } }],
    ])("ends a child's %s on the main session", async (toolName, response, ended) => {
      interpret(spawned("child", SESSION));
      interpret(launch("child", toolName, response));
      await record(notification("t-1", "completed"));
      expect(emitted.map((e) => [e.sessionId, expectValid(e)])).toMatchObject([[SESSION, ended]]);
    });

    // Core reads a frame on a child's session as subagent activity, or ignores its primitives.
    it("opens and renews a child's task, and arms its Monitor, on the main session", async () => {
      interpret(spawned("child", SESSION));
      const armed = frame({ sessionUpdate: "tool_call", toolCallId: "mon", title: "Monitor", rawInput: { description: "log" } }, "child");
      const opened = [...emissionsOf(interpret(armed)), ...emissionsOf(interpret(launch("child")))];
      await settle(30_000);
      const started = { background_task: { id: "t-1", state: "started" } };
      expect([...opened, ...emitted].map((e) => [e.sessionId, expectValid(e)])).toMatchObject([
        [SESSION, { monitor: { description: "log" } }],
        [SESSION, started],
        [SESSION, started],
      ]);
    });

    it("ends a child's shell that its own main session stops", () => {
      interpret(spawned("child", SESSION));
      interpret(launch("child"));
      const stop = { sessionUpdate: "tool_call_update", toolCallId: "stop", _meta: { claudeCode: { toolName: "TaskStop", toolResponse: { task_id: "t-1", message: "Successfully stopped task: t-1" } } } };
      expect(interpret(frame(stop, "unrelated"))).toEqual([]);
      expect(emissionsOf(interpret(frame(stop))).map(expectValid)).toMatchObject([taskEnd, waitEnd]);
    });

    it("ends the shells killed with a cancelled child, and leaves another child's alone", () => {
      for (const child of ["child", "other"]) {
        interpret(spawned(child, SESSION));
        interpret(launch(child));
      }
      const out = idle("child", SESSION, "cancelled");
      expect(out.map((e) => e.sessionId)).toEqual([SESSION, SESSION]);
      expect(out.map(expectValid)).toMatchObject([taskEnd, waitEnd]);
    });

    it("ends a child's shell when the child finished before its launch was read, also around a permission request", async () => {
      const waiting = frame({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "requires_action" } });
      interpret(spawned("child", SESSION));
      await settle(1000);
      await record(agentResult("completed"));
      await settle(1000);
      [waiting, spawned("child", SESSION), launch("child")].forEach((f) => interpret(f));
      await settle(100);
      expect(emitted.map(expectValid)).toMatchObject([taskEnd, waitEnd]);
    });

    it("ends a resumed child's shell on a new foreground result, not on one of an earlier run", async () => {
      interpret(spawned("child", SESSION));
      await record(agentResult("completed"));
      idle("child", SESSION, "end_turn");
      await settle(1000);
      interpret(spawned("child", SESSION));
      await settle(1000);
      interpret(launch("child"));
      expect(idle("child", SESSION, "end_turn")).toEqual([]);
      await record(agentResult("async_launched") + agentResult("completed", "other"));
      expect(emitted).toEqual([]);
      await record(agentResult("completed"));
      expect(emitted.map(expectValid)).toMatchObject([taskEnd, waitEnd]);
    });

    it.each([
      ["a child that failed", "child", SESSION, "error"],
      ["a child of a child", "grandchild", "child", "end_turn"],
    ])("releases the task of %s, and ends the wait with the shell, which may live on", async (_name, sessionId, parent, stopReason) => {
      interpret(spawned("child", SESSION));
      interpret(spawned(sessionId, parent));
      interpret(launch(sessionId));
      await settle(100);
      expect(idle(sessionId, parent, stopReason).map((e) => [e.sessionId, e.aoe])).toEqual([[SESSION, { background_task: { id: "t-1", state: "ended" } }]]);
      expect(idle(sessionId, parent, stopReason)).toEqual([]);
      await settle(120_000);
      expect(emitted).toEqual([]);
      await record(notification("t-1", "completed"));
      expect(emitted.map((e) => e.aoe)).toEqual([{ background_task: { id: "toolu_1", state: "ended", status: "completed" } }]);
    });
  });

  describe("session/load replay (core: load_replay_drops_monitor_and_wakeup_arms)", () => {
    const loadRequest = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/load", params: { sessionId: SESSION, cwd: "/w", mcpServers: [] } });
    const response = (id: number): Frame => {
      const value = { jsonrpc: "2.0", id, result: {} };
      return { value, raw: Buffer.from(JSON.stringify(value)) };
    };
    const replayed = () => [
      call("old-wake", "ScheduleWakeup", { delaySeconds: 60, reason: "old" }),
      call("old-mon", "Monitor", { description: "old monitor" }),
      metadata("old-mon", "Monitor", { taskId: "mon-old", timeoutMs: 300_000, persistent: false }),
      metadata("old-bash", "Bash", { stdout: "", backgroundTaskId: "bg-old" }),
      metadata("old-wf", "Workflow", { status: "async_launched", taskId: "wf-old", runId: "run-old", workflowName: "w", transcriptDir: "" }),
    ];

    it("treats a subagent's replayed calls like its root's", async () => {
      const window = new LoadWindow();
      interpret = createClaudeLifecycle(tracker, () => NOW, window);
      window.onClientLine(loadRequest);
      interpret(frame({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } }));
      const old = { sessionUpdate: "tool_call_update", toolCallId: "old", _meta: { claudeCode: { toolName: "Bash", toolResponse: { backgroundTaskId: "bg-old" } } } };
      expect(interpret(frame(old, "child"))).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      interpret(response(7));
      expect(interpret(frame({ ...old, toolCallId: "new" }, "child"))).toHaveLength(1);
    });

    it("emits nothing and opens no task inside the window, and emits normally after the response", async () => {
      const window = new LoadWindow();
      interpret = createClaudeLifecycle(tracker, () => NOW, window);
      window.onClientLine(loadRequest);
      for (const f of replayed()) {
        expect(interpret(f)).toEqual([]);
      }
      await settle();
      expect(files.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      // The replay of another session is not affected.
      expect(interpret(frame({ sessionUpdate: "tool_call", toolCallId: "o", title: "Monitor", rawInput: { description: "x" } }, "other"))).toHaveLength(1);

      expect(interpret(response(7))).toEqual([]);
      expect(only(call("new-wake", "ScheduleWakeup", { delaySeconds: 60 })).aoe.wakeup).toBeDefined();
      expect(expectValid(only(metadata("new-bash", "Bash", { stdout: "", backgroundTaskId: "bg-new" }))).background_task).toMatchObject({ id: "bg-new", state: "started" });
    });
  });
});
