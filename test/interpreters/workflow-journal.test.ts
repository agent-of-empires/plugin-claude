// Ported from core's src/acp/workflow_journal.rs tests. Core's per-agent events
// (launched, completed, detached) are issue #11; here only the counts are checked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { followJournal, type JournalProgress } from "../../src/interpreters/workflow-journal";
import { FakeFiles, STORE, settle } from "./fakes";

const DIR = `${STORE}/projects/p/s/subagents/workflows/wf_1`;
const JOURNAL = `${DIR}/journal.jsonl`;

const STARTED_A1 = '{"type":"started","agentId":"a1","label":"draft:one","phase":"Draft","key":"k1"}';
const STARTED_A2 = '{"type":"started","agentId":"a2","label":"verify:one","phase":"Verify","key":"k2"}';
const RESULT_A1 = '{"type":"result","agentId":"a1","key":"k1","result":{"path":"/tmp/x.md","summary":"drafted"}}';

describe("followJournal", () => {
  let files: FakeFiles;
  let progress: JournalProgress[];
  const follow = (transcriptDir = DIR) => followJournal({ files, transcriptDir, onProgress: (p) => progress.push(p) });

  beforeEach(() => {
    vi.useFakeTimers();
    files = new FakeFiles();
    progress = [];
    files.put(`${STORE}/settings.json`, "{}");
  });
  afterEach(() => vi.useRealTimers());

  it("counts unique starts and results (core: journal_entries_launch_and_complete_agents)", async () => {
    files.put(
      JOURNAL,
      [
        '{"type":"launched"}',
        STARTED_A1,
        STARTED_A2,
        RESULT_A1,
        // Ignored: duplicate result, path-like agent id, unknown entry.
        RESULT_A1,
        '{"type":"started","agentId":"../escape","label":"x","phase":"Draft"}',
        '{"type":"progress","agentId":"a1"}',
        "not json",
        "",
      ].join("\n") + "\n",
    );
    follow();
    await settle();
    // One batch: one report.
    expect(progress).toEqual([{ completed: 1, total: 2 }]);
  });

  it("counts a duplicate start once, and reports again only when a count changes", async () => {
    files.put(JOURNAL, STARTED_A1 + "\n" + STARTED_A1 + "\n");
    follow();
    await settle();
    files.append(JOURNAL, STARTED_A1 + "\n");
    files.fire();
    await settle(100);
    files.append(JOURNAL, RESULT_A1 + "\n");
    files.fire();
    await settle(100);
    expect(progress).toEqual([
      { completed: 0, total: 1 },
      { completed: 1, total: 1 },
    ]);
  });

  it("never reports more completed than total", async () => {
    files.put(JOURNAL, RESULT_A1 + "\n");
    follow();
    await settle();
    expect(progress).toEqual([{ completed: 0, total: 0 }]);
  });

  it("counts a result only for an agent that started", async () => {
    files.put(JOURNAL, STARTED_A2 + "\n" + RESULT_A1 + "\n");
    follow();
    await settle();
    expect(progress).toEqual([{ completed: 0, total: 1 }]);
  });

  it("counts a result that arrives before its start once the start is read", async () => {
    files.put(JOURNAL, RESULT_A1 + "\n");
    follow();
    await settle();
    files.append(JOURNAL, STARTED_A1 + "\n");
    files.fire();
    await settle(100);
    expect(progress).toEqual([
      { completed: 0, total: 0 },
      { completed: 1, total: 1 },
    ]);
  });

  it("does not attach to a journal path before the journal exists", async () => {
    files.put(`${DIR}/other.txt`, "x");
    follow();
    await settle(5000);
    expect(files.reads).toEqual([]);
    expect(files.listeners.size).toBe(0);
    files.put(JOURNAL, STARTED_A1 + "\n");
    await settle(2000);
    expect(progress).toEqual([{ completed: 0, total: 1 }]);
  });

  it("accepts only plain agent ids", async () => {
    const id = (agentId: string) => JSON.stringify({ type: "started", agentId });
    files.put(JOURNAL, [id("ok_1-A"), id("a/b"), id("a b"), id(""), id("x".repeat(129)), id("y".repeat(128))].join("\n") + "\n");
    follow();
    await settle();
    expect(progress).toEqual([{ completed: 0, total: 2 }]);
  });

  it("waits for a directory the run has not created yet", async () => {
    follow();
    await settle(5000);
    expect(progress).toEqual([]);
    files.put(JOURNAL, STARTED_A1 + "\n");
    await settle(2000);
    expect(progress).toEqual([{ completed: 0, total: 1 }]);
  });

  it("follows a directory that reaches the store through a symlink", async () => {
    files.put(JOURNAL, STARTED_A1 + "\n");
    files.real.set(`${STORE}/link`, DIR);
    follow(`${STORE}/link`);
    await settle();
    expect(progress).toEqual([{ completed: 0, total: 1 }]);
  });

  it("does not follow a directory outside the store (core: a_directory_outside_the_claude_home_is_not_followed)", async () => {
    files.put(JOURNAL, STARTED_A1 + "\n");
    files.put("/elsewhere/wf/journal.jsonl", STARTED_A1 + "\n");
    const escaping = `${DIR}/../../../../../..//elsewhere/wf`;
    files.real.set(escaping, "/elsewhere/wf");
    files.real.set(`${STORE}/`, STORE);
    for (const dir of ["/elsewhere/wf", escaping, "", STORE, `${STORE}/`]) {
      const tail = follow(dir);
      await settle(5000);
      expect(progress, dir).toEqual([]);
      expect(files.reads, dir).toEqual([]);
      expect(vi.getTimerCount(), dir).toBe(0);
      tail.stop();
    }
  });

  it("does not follow a journal.jsonl that is a symlink out of the store", async () => {
    files.put(JOURNAL, STARTED_A1 + "\n");
    files.put("/elsewhere/journal.jsonl", STARTED_A1 + "\n");
    files.real.set(JOURNAL, "/elsewhere/journal.jsonl");
    follow();
    await settle(5000);
    expect(progress).toEqual([]);
    expect(files.reads).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops on dispose: no timer, no watcher, no further progress", async () => {
    files.put(JOURNAL, STARTED_A1 + "\n");
    const tail = follow();
    await settle();
    expect(files.listeners.size).toBe(1);
    tail.stop();
    expect(files.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    files.append(JOURNAL, STARTED_A2 + "\n");
    await settle(60_000);
    expect(progress).toEqual([{ completed: 0, total: 1 }]);
  });
});
