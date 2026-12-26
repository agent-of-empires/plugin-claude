// The window in which claude-agent-acp replays a session: from the client's
// `session/load` request until the agent's response to it. The replayed tool calls
// are old, so they must not arm wakeups or monitors or open tasks (core drops them
// too). The interpreters see only agent frames, so the request is sniffed on the
// client side by `sniffLines`, which changes nothing about the relay.
//
// It also tracks the open `session/prompt` requests, so that a turn nobody prompted can be told apart.

import { isObject } from "../proxy-sdk/envelope.js";

/** A client line longer than this is not a `session/load`, and is not buffered. It can be a prompt with an image, see `onLongLine`. */
const MAX_LINE_BYTES = 1024 * 1024;

export class LoadWindow {
  /** JSON-RPC id of each `session/load` that has no response yet, to its session id. */
  private readonly pending = new Map<string, string>();
  /** The same for each `session/prompt`. */
  private readonly prompts = new Map<string, string>();
  /** A client line too long to read came in, and no prompt has ended since that is not in `prompts`. */
  private unreadPrompt = false;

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
      (msg.method === "session/load" ? this.pending : this.prompts).set(JSON.stringify(id), sessionId);
    }
  }

  /** A client line that was too long to read. Only a prompt gets that long, but its id and session are unknown. */
  onLongLine(): void {
    this.unreadPrompt = true;
  }

  /** One agent-to-client message: a response (no `method`) closes the window of its id. */
  onAgentFrame(value: Record<string, unknown>): void {
    if (value.method === undefined && value.id !== undefined) {
      const id = JSON.stringify(value.id);
      const known = [this.pending.delete(id), this.prompts.delete(id)].includes(true);
      // Only a prompt's result has a stop reason.
      if (!known && (value.error !== undefined || (isObject(value.result) && value.result.stopReason !== undefined))) {
        this.unreadPrompt = false;
      }
    }
  }

  isLoading(sessionId: string): boolean {
    return [...this.pending.values()].includes(sessionId);
  }

  /** The id of the session's latest open prompt, or null while nobody prompted it. An unread prompt counts for every session. */
  openPrompt(sessionId: string): string | null {
    return [...this.prompts].reverse().find(([, prompted]) => prompted === sessionId)?.[0] ?? (this.unreadPrompt ? "unread" : null);
  }
}

/** Splits the bytes of a stream into lines and passes each to `onLine`. A line that is too long is skipped, and reported to `onLong`. */
export function sniffLines(onLine: (line: string) => void, onLong: () => void = () => undefined): (chunk: Buffer) => void {
  let carry = Buffer.alloc(0);
  let skipping = false;
  return (chunk) => {
    let rest = chunk;
    for (;;) {
      const end = rest.indexOf(0x0a);
      if (end < 0) {
        if (!skipping) {
          if (carry.length + rest.length > MAX_LINE_BYTES) {
            carry = Buffer.alloc(0);
            skipping = true;
            onLong();
          } else {
            carry = Buffer.concat([carry, rest]);
          }
        }
        return;
      }
      if (!skipping) {
        if (carry.length + end <= MAX_LINE_BYTES) {
          onLine(Buffer.concat([carry, rest.subarray(0, end)]).toString("utf8"));
        } else {
          onLong();
        }
      }
      carry = Buffer.alloc(0);
      skipping = false;
      rest = rest.subarray(end + 1);
    }
  };
}
