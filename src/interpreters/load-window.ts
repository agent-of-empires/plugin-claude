// The window in which claude-agent-acp replays a session: from the client's
// `session/load` request until the agent's response to it. The replayed tool calls
// are old, so they must not arm wakeups or monitors or open tasks (core drops them
// too). The interpreters see only agent frames, so the request is sniffed on the
// client side by `sniffLines`, which changes nothing about the relay.
//
// It also tracks the open `session/prompt` requests, so that a turn nobody prompted can be told apart.

import { isObject } from "../proxy-sdk/envelope.js";
import { LineSplitter, splitDelimiter } from "../proxy-sdk/lines.js";

/** Core ends a prompt whose response never came once its accounting is followed by this much silence (`SILENT_ORPHAN_FAST_GRACE_DEFAULT`). */
const LOST_RESPONSE_MS = 20_000;

export class LoadWindow {
  /** JSON-RPC id of each `session/load` that has no response yet, to its session id. */
  private readonly pending = new Map<string, string>();
  /** The same for each `session/prompt`. */
  private readonly prompts = new Map<string, string>();
  /** When each session's latest frame came, if that was a turn's accounting. */
  private readonly accounted = new Map<string, number>();
  /** Sessions whose open prompt core has ended without a response. */
  private readonly lost = new Set<string>();
  /** Called with the session when one of its prompts opens or ends. */
  onPromptChange: (sessionId: string) => void = () => undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** One client-to-agent line, without its delimiter. */
  onClientLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(msg) || (msg.method !== "session/load" && msg.method !== "session/prompt") || !isObject(msg.params)) {
      return;
    }
    const { id } = msg;
    const { sessionId } = msg.params;
    if ((typeof id === "string" || typeof id === "number") && typeof sessionId === "string") {
      if (msg.method === "session/load") {
        this.pending.set(JSON.stringify(id), sessionId);
      } else {
        // Core sends one prompt at a time (it steers with another method), so an older one is over.
        for (const [older, prompted] of this.prompts) {
          if (prompted === sessionId) {
            this.prompts.delete(older);
          }
        }
        this.accounted.delete(sessionId);
        this.lost.delete(sessionId);
        this.prompts.set(JSON.stringify(id), sessionId);
        this.onPromptChange(sessionId);
      }
    }
  }

  /** One agent-to-client message: a response (no `method`) closes the window of its id. */
  onAgentFrame(value: Record<string, unknown>): void {
    if (value.method === "session/update" && isObject(value.params) && typeof value.params.sessionId === "string") {
      const { sessionId, update } = value.params;
      const now = this.now();
      if (now - (this.accounted.get(sessionId) ?? now) >= LOST_RESPONSE_MS) {
        this.lost.add(sessionId);
      }
      if (isObject(update) && update.sessionUpdate === "usage_update" && update.cost != null) {
        this.accounted.set(sessionId, now);
      } else {
        this.accounted.delete(sessionId);
      }
    }
    if (value.method === undefined && value.id !== undefined) {
      const id = JSON.stringify(value.id);
      this.pending.delete(id);
      const prompted = this.prompts.get(id);
      if (prompted !== undefined) {
        this.prompts.delete(id);
        this.onPromptChange(prompted);
      }
    }
  }

  isLoading(sessionId: string): boolean {
    return [...this.pending.values()].includes(sessionId);
  }

  /** The id of the session's open prompt, or null while nobody prompted it. */
  openPrompt(sessionId: string): string | null {
    return this.lost.has(sessionId) ? null : ([...this.prompts].find(([, prompted]) => prompted === sessionId)?.[0] ?? null);
  }
}

/** Splits the bytes of a stream into lines and passes each to `onLine`, whatever its size: a prompt can hold images. */
export function sniffLines(onLine: (line: string) => void): (chunk: Buffer) => void {
  const splitter = new LineSplitter();
  return (chunk) => splitter.push(chunk).forEach((line) => onLine(splitDelimiter(line).body.toString("utf8")));
}
