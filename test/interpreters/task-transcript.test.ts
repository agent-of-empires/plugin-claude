// Ported from core's src/acp/task_transcript.rs tests.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_LOOKBACK_BYTES, READ_CHUNK_BYTES } from "../../src/interpreters/file-tail";
import { findSessionTranscript, followTask, summaryExitCode, terminalNotification, type TaskEnd } from "../../src/interpreters/task-transcript";
import { FakeFiles, STORE, settle } from "./fakes";

const SESSION = "sess-1";
const TRANSCRIPT = `${STORE}/projects/-enc/${SESSION}.jsonl`;

/** The shape of the entries Claude Code writes: a JSON line whose string holds the notification. */
function notificationLine(taskId: string, status: string | null, summary?: string): string {
  const parts = [`<task-id>${taskId}</task-id>`, "<tool-use-id>toolu_1</tool-use-id>"];
  if (status) {
    parts.push(`<status>${status}</status>`);
  }
  if (summary !== undefined) {
    parts.push(`<summary>${summary}</summary>`);
  }
  const content = `<task-notification>\n${parts.join("\n")}\n</task-notification>`;
  return JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-01-01T00:00:05Z", content }) + "\n";
}

const entryCarrying = (kind: string, message: unknown) => JSON.stringify({ type: kind, message }) + "\n";
const fullText = (taskId: string) =>
  `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n</task-notification>`;
const ends = (line: string) => terminalNotification(line, "t-1", "toolu_1") !== null;

describe("terminalNotification", () => {
  it("an echo of a notification does not end the task (core: an_echo_of_a_notification_does_not_end_the_task)", () => {
    const text = fullText("t-1");
    const cases: Array<[string, string, boolean]> = [
      ["tool result echo", entryCarrying("user", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: text }] }), false],
      ["model text", entryCarrying("assistant", { role: "assistant", content: [{ type: "text", text }] }), false],
      ["api dump", entryCarrying("api-request-blob", { role: "user", content: text }), false],
      ["user text that only mentions it", entryCarrying("user", { role: "user", content: `see ${text}` }), false],
      ["queued user text that only mentions it", JSON.stringify({ type: "queue-operation", operation: "enqueue", content: `what about ${text}` }) + "\n", false],
      ["dequeue", JSON.stringify({ type: "queue-operation", operation: "dequeue", content: text }) + "\n", false],
      ["the delivered user message", entryCarrying("user", { role: "user", content: text }), true],
      ["the delivered user message as text parts", entryCarrying("user", { role: "user", content: [{ type: "text", text }] }), true],
    ];
    for (const [name, line, want] of cases) {
      expect(ends(line), name).toBe(want);
    }
  });

  it("only a terminal notification of the task ends it (core: only_a_terminal_notification_of_the_task_ends_it)", () => {
    const cases: Array<[string, string, boolean]> = [
      ["completed", notificationLine("t-1", "completed"), true],
      ["failed", notificationLine("t-1", "failed"), true],
      ["stopped", notificationLine("t-1", "stopped"), true],
      ["killed", notificationLine("t-1", "killed"), true],
      ["still running", notificationLine("t-1", "running"), false],
      ["monitor event, no status", notificationLine("t-1", null), false],
      ["another task", notificationLine("t-2", "completed"), false],
      ["earlier incarnation of the same task id", notificationLine("t-1", "completed").replace("toolu_1", "toolu_old"), false],
      [
        "quoted task identity in another task's result",
        entryCarrying("user", {
          content: `<task-notification><task-id>other</task-id><tool-use-id>other</tool-use-id><status>completed</status><result>${fullText("t-1")}</result></task-notification>`,
        }),
        false,
      ],
      [
        "quoted terminal status inside a running task's result",
        notificationLine("t-1", "running").replace("</task-notification>", "<result><status>completed</status></result></task-notification>"),
        false,
      ],
      ["completion without captured tool identity", notificationLine("t-1", "completed").replace("<tool-use-id>toolu_1</tool-use-id>\\n", ""), false],
      [
        "summary cannot supply missing launch identity",
        entryCarrying("user", {
          content: "<task-notification><task-id>t-1</task-id><status>completed</status><summary>quoted <tool-use-id>toolu_1</tool-use-id></summary></task-notification>",
        }),
        false,
      ],
      [
        "summary cannot supply terminal status",
        notificationLine("t-1", null).replace("</task-notification>", "<summary><status>completed</status></summary></task-notification>"),
        false,
      ],
      ["not a notification", '{"type":"user","content":"<task-id>t-1</task-id><status>completed</status>"}\n', false],
    ];
    for (const [name, line, want] of cases) {
      expect(ends(line), name).toBe(want);
    }
  });

  it("returns the status and the exit code of the summary (no core fixture for the exit code)", () => {
    const end = (summary: string, status = "failed") => terminalNotification(notificationLine("t-1", status, summary), "t-1", "toolu_1");
    expect(end('Background command "make" failed (exit code 2)')).toEqual({ status: "failed", exitCode: 2 });
    expect(end("Background command completed (exit code 0)", "completed")).toEqual({ status: "completed", exitCode: 0 });
    expect(end("killed")).toEqual({ status: "failed", exitCode: undefined });
    expect(terminalNotification(notificationLine("t-1", "completed"), "t-1", "toolu_1")).toEqual({ status: "completed", exitCode: undefined });
  });
});

describe("summaryExitCode", () => {
  it("reads only a trailing code", () => {
    expect(summaryExitCode("failed (exit code 2)")).toBe(2);
    expect(summaryExitCode("failed (exit code -1)")).toBe(-1);
    expect(summaryExitCode("failed with exit code 7  ")).toBe(7);
    expect(summaryExitCode('ran "echo exit code 9" then finished')).toBeUndefined();
    expect(summaryExitCode("exit code ")).toBeUndefined();
    expect(summaryExitCode("exit code x1")).toBeUndefined();
    expect(summaryExitCode("exit code 99999999999")).toBeUndefined();
  });
});

describe("findSessionTranscript", () => {
  it("is found under any encoded cwd and refuses hostile ids (core: the_session_transcript_is_found_under_any_encoded_cwd)", async () => {
    const files = new FakeFiles();
    files.put(TRANSCRIPT, "");
    expect(await findSessionTranscript(files, STORE, SESSION)).toBe(TRANSCRIPT);
    expect(await findSessionTranscript(files, STORE, "sess-2")).toBeNull();
    for (const hostile of ["", "..", "../x", "a/b", "a\\b"]) {
      expect(await findSessionTranscript(files, STORE, hostile)).toBeNull();
    }
  });
});

describe("followTask", () => {
  let files: FakeFiles;
  let ended: TaskEnd[];
  let gone: number;
  const follow = (sessionId = SESSION) => followTask({ files, sessionId, agentId: sessionId, taskId: "t-1", toolCallId: "toolu_1", onEnd: (e) => ended.push(e), onGone: () => (gone += 1) });

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeFiles();
    ended = [];
    gone = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("a live start reads only the last 256 KiB, so it finds a notification inside the window (core: LIVE_LOOKBACK_BYTES)", async () => {
    const filler = ("x".repeat(999) + "\n").repeat(Math.ceil((LIVE_LOOKBACK_BYTES * 3) / 1000));
    const content = filler + notificationLine("t-1", "killed");
    files.put(TRANSCRIPT, content);
    follow();
    await settle();
    expect(ended).toEqual([{ status: "killed", exitCode: undefined }]);
    const read = files.reads.reduce((sum, r) => sum + Math.min(r.length, content.length - r.offset), 0);
    // The window starts one byte early, to tell a partial first line from a whole one.
    expect(files.reads[0].offset).toBe(content.length - LIVE_LOOKBACK_BYTES - 1);
    expect(read).toBeLessThanOrEqual(LIVE_LOOKBACK_BYTES + 1);
    expect(files.listeners.size).toBe(0);
  });

  it("a live start does not see a notification written before the window", async () => {
    files.put(TRANSCRIPT, notificationLine("t-1", "killed") + "x\n".repeat(LIVE_LOOKBACK_BYTES));
    follow();
    await settle();
    expect(ended).toEqual([]);
  });

  it("finds a notification straddling a chunk boundary (core: a_notification_straddling_a_chunk_boundary_is_found)", async () => {
    files.put(TRANSCRIPT, "seed\n");
    follow();
    await settle();
    // The line starts 49 bytes before the first chunk boundary of the next scan and runs past it.
    files.append(TRANSCRIPT, "x".repeat(READ_CHUNK_BYTES - 50) + "\n" + notificationLine("t-1", "failed", "failed (exit code 2)") + '{"type":"user"}\n');
    files.fire();
    await settle(100);
    expect(ended).toEqual([{ status: "failed", exitCode: 2 }]);
    expect(files.reads.length).toBeGreaterThan(1);
    expect(files.reads.at(-1)!.offset).toBeGreaterThanOrEqual(READ_CHUNK_BYTES);
  });

  it("stops at the first terminal notification without reading the rest", async () => {
    files.put(TRANSCRIPT, "");
    follow();
    await settle();
    files.append(TRANSCRIPT, notificationLine("t-1", "completed") + "x".repeat(READ_CHUNK_BYTES * 2));
    files.fire();
    await settle(100);
    expect(ended).toHaveLength(1);
    expect(files.reads).toHaveLength(1);
  });

  it("wakes on a change after the initial scan and ends once", async () => {
    files.put(TRANSCRIPT, '{"type":"user"}\n');
    follow();
    await settle();
    expect(ended).toEqual([]);
    files.append(TRANSCRIPT, notificationLine("t-1", "running"));
    files.fire();
    await settle(100);
    expect(ended).toEqual([]);
    files.append(TRANSCRIPT, notificationLine("t-1", "completed"));
    files.fire();
    await settle(100);
    files.append(TRANSCRIPT, notificationLine("t-1", "failed"));
    files.fire();
    await settle(100);
    expect(ended).toEqual([{ status: "completed", exitCode: undefined }]);
  });

  it("reads a line completed by a later append across polls", async () => {
    const line = notificationLine("t-1", "completed");
    files.watching = false;
    files.put(TRANSCRIPT, line.slice(0, 40));
    follow();
    await settle();
    files.append(TRANSCRIPT, line.slice(40));
    await settle(files.pollMs);
    expect(ended).toHaveLength(1);
  });

  it("restarts from the top when the transcript shrinks", async () => {
    files.put(TRANSCRIPT, "y".repeat(500) + "\n");
    follow();
    await settle();
    files.put(TRANSCRIPT, notificationLine("t-1", "stopped"));
    files.fire();
    await settle(100);
    expect(ended).toEqual([{ status: "stopped", exitCode: undefined }]);
  });

  it("gives up once when the transcript cannot be found (core: a_transcript_that_cannot_be_found_ends_tracking)", async () => {
    follow();
    await settle(60_000);
    expect(gone).toBe(1);
    expect(ended).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not end a task while the transcript lookup fails, and finds it once the lookup recovers", async () => {
    files.failing.find = true;
    follow();
    await settle(10_000);
    expect(gone).toBe(0);
    expect(ended).toEqual([]);
    files.put(TRANSCRIPT, notificationLine("t-1", "completed"));
    files.failing.find = false;
    await settle(2000);
    expect(gone).toBe(0);
    expect(ended).toEqual([{ status: "completed", exitCode: undefined }]);
  });

  it("does not end a task whose lookups fail mid-tail, and picks up where it recovers", async () => {
    files.put(TRANSCRIPT, '{"type":"user"}\n');
    follow();
    await settle();
    files.failing = { storeRoot: true, find: true, stat: true };
    files.append(TRANSCRIPT, notificationLine("t-1", "completed"));
    files.fire();
    await settle(10_000);
    expect(gone).toBe(0);
    expect(ended).toEqual([]);
    files.failing = { storeRoot: false, find: false, stat: false };
    await settle(2000);
    expect(gone).toBe(0);
    expect(ended).toEqual([{ status: "completed", exitCode: undefined }]);
  });

  it("keeps its offset across a transient error instead of applying the lookback again", async () => {
    files.put(TRANSCRIPT, '{"type":"user"}\n');
    follow();
    await settle();
    files.failing = { storeRoot: true, find: true, stat: true };
    // The notification is written during the outage, with more than the lookback after it.
    files.append(TRANSCRIPT, notificationLine("t-1", "completed") + '{"type":"user"}\n'.repeat(Math.ceil((LIVE_LOOKBACK_BYTES * 2) / 16)));
    files.fire();
    await settle(10_000);
    expect(ended).toEqual([]);
    files.failing = { storeRoot: false, find: false, stat: false };
    await settle(2000);
    expect(gone).toBe(0);
    expect(ended).toEqual([{ status: "completed", exitCode: undefined }]);
  });

  it("polls when no watcher can be installed", async () => {
    files.watching = false;
    files.put(TRANSCRIPT, "");
    follow();
    await settle();
    files.append(TRANSCRIPT, notificationLine("t-1", "completed"));
    await settle(files.pollMs);
    expect(ended).toHaveLength(1);
  });

  it("gives up on a session id that is not a file name, without looking", async () => {
    files.put(TRANSCRIPT, "");
    follow("../x");
    await settle();
    expect(gone).toBe(1);
    expect(files.reads).toEqual([]);
  });

  it("stop clears the timer and the watcher", async () => {
    files.put(TRANSCRIPT, "");
    const tail = follow();
    await settle();
    expect(files.listeners.size).toBe(1);
    tail.stop();
    expect(files.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    files.append(TRANSCRIPT, notificationLine("t-1", "completed"));
    await settle(60_000);
    expect(ended).toEqual([]);
  });
});
