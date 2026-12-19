// Follows a Claude `Workflow` run's `journal.jsonl`, which lists each agent the
// run starts (`started`) and the result it returns (`result`), and reports the
// counts as run progress. Per-agent events are not emitted. Ported from core's
// `src/acp/workflow_journal.rs`.

import { isObject } from "../proxy-sdk/envelope.js";
import { FileTail, Rejected } from "./file-tail.js";
import type { FileSource } from "./file-source.js";

/** Agent ids name transcript files, so only plain ids count. */
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface JournalProgress {
  completed: number;
  total: number;
}

/**
 * `transcriptDir` comes from the agent process, so it is only followed inside
 * the Claude store, and never the store itself. Resolves to the journal path,
 * or null while the directory does not exist yet.
 */
export async function journalPath(files: FileSource, transcriptDir: string): Promise<string | null> {
  if (transcriptDir === "") {
    throw new Rejected("empty transcript directory");
  }
  let store: string | null;
  try {
    store = await files.storeRoot();
  } catch {
    return null;
  }
  const root = await files.realpath(store);
  if (root === null) {
    throw new Rejected("the Claude store does not exist");
  }
  const dir = await files.realpath(transcriptDir);
  if (dir === null) {
    return null;
  }
  const prefix = root.endsWith("/") ? root : `${root}/`;
  if (!dir.startsWith(prefix)) {
    throw new Rejected("transcript directory outside the Claude store");
  }
  // The journal itself may be a symlink out of the store. While it is absent there is
  // no verified target to follow, so the next poll resolves it again.
  const journal = await files.realpath(`${dir}/journal.jsonl`);
  if (journal !== null && !journal.startsWith(prefix)) {
    throw new Rejected("journal outside the Claude store");
  }
  return journal;
}

export interface JournalFollow {
  files: FileSource;
  transcriptDir: string;
  /** After a read that changed the counts. */
  onProgress(progress: JournalProgress): void;
}

export function followJournal(opts: JournalFollow): FileTail {
  const started = new Set<string>();
  const results = new Set<string>();
  let dirty = false;
  const tail = new FileTail({
    files: opts.files,
    resolve: () => journalPath(opts.files, opts.transcriptDir),
    onLine: (line) => {
      let entry: unknown;
      try {
        entry = JSON.parse(line.toString("utf8"));
      } catch {
        return;
      }
      if (!isObject(entry) || typeof entry.agentId !== "string" || !AGENT_ID.test(entry.agentId)) {
        return;
      }
      const into = entry.type === "started" ? started : entry.type === "result" ? results : null;
      if (into && !into.has(entry.agentId)) {
        into.add(entry.agentId);
        dirty = true;
      }
    },
    onScanned: () => {
      if (dirty) {
        dirty = false;
        // Only an agent that started can complete (the contract forbids `completed` above `total`);
        // a result that arrived before its start counts once the start is read.
        let completed = 0;
        for (const id of results) {
          if (started.has(id)) {
            completed += 1;
          }
        }
        opts.onProgress({ completed, total: started.size });
      }
    },
  });
  tail.start();
  return tail;
}
