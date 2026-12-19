// The window in which claude-agent-acp replays a session: from the client's
// `session/load` request until the agent's response to it. The replayed tool calls
// are old, so they must not arm wakeups or monitors or open tasks (core drops them
// too). The interpreters see only agent frames, so the request is sniffed on the
// client side by `sniffLines`, which changes nothing about the relay.

import { isObject } from "../proxy-sdk/envelope.js";

/** A client line longer than this is not a `session/load`, and is not buffered. */
const MAX_LINE_BYTES = 1024 * 1024;

export class LoadWindow {
  /** JSON-RPC id of each `session/load` that has no response yet, to its session id. */
  private readonly pending = new Map<string, string>();

  /** One client-to-agent line, without its delimiter. */
  onClientLine(line: string): void {
    if (!line.includes('"session/load"')) {
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(msg) || msg.method !== "session/load" || !isObject(msg.params)) {
      return;
    }
    const { id } = msg;
    const { sessionId } = msg.params;
    if ((typeof id === "string" || typeof id === "number") && typeof sessionId === "string") {
      this.pending.set(JSON.stringify(id), sessionId);
    }
  }

  /** One agent-to-client message: a response (no `method`) closes the window of its id. */
  onAgentFrame(value: Record<string, unknown>): void {
    if (value.method === undefined && value.id !== undefined) {
      this.pending.delete(JSON.stringify(value.id));
    }
  }

  isLoading(sessionId: string): boolean {
    return [...this.pending.values()].includes(sessionId);
  }
}

/** Splits the bytes of a stream into lines and passes each to `onLine`. A line that is too long is skipped. */
export function sniffLines(onLine: (line: string) => void): (chunk: Buffer) => void {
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
          } else {
            carry = Buffer.concat([carry, rest]);
          }
        }
        return;
      }
      if (!skipping) {
        onLine(Buffer.concat([carry, rest.subarray(0, end)]).toString("utf8"));
      }
      carry = Buffer.alloc(0);
      skipping = false;
      rest = rest.subarray(end + 1);
    }
  };
}
