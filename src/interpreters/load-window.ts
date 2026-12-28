// The window in which claude-agent-acp replays a session: from the client's
// `session/load` request until the agent's response to it. The replayed tool calls
// are old, so they must not arm wakeups or monitors or open tasks. A seeded
// history load can still keep their passive tool-call annotations. The interpreters
// see only agent frames, so the request is sniffed on the client side by
// `sniffLines`, which changes nothing about the relay.
//
// It also tracks the open `session/prompt` requests, so that a turn nobody prompted can be told apart.

import { isObject } from "../proxy-sdk/envelope.js";

const LF = 0x0a;
const CR = 0x0d;

export class LoadWindow {
  /** JSON-RPC id of each `session/load` that has no response yet, to its session id. */
  private readonly pending = new Map<string, string>();
  /** The same for each `session/prompt`. */
  private readonly prompts = new Map<string, string>();
  /** Prompts with no response when a later one of their session opened. */
  private readonly replaced = new Set<string>();
  /** Called with the session when one of its prompts opens or ends. */
  onPromptChange: (sessionId: string) => void = () => undefined;
  /** How many times each session's prompts have opened or ended. */
  private readonly changes = new Map<string, number>();

  private changed(sessionId: string): void {
    this.changes.set(sessionId, this.generation(sessionId) + 1);
    this.onPromptChange(sessionId);
  }

  generation(sessionId: string): number {
    return this.changes.get(sessionId) ?? 0;
  }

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
            this.replaced.add(older);
          }
        }
        this.replaced.delete(JSON.stringify(id));
        this.prompts.set(JSON.stringify(id), sessionId);
        this.changed(sessionId);
      }
    }
  }

  /** One agent-to-client message: a response (no `method`) closes the window of its id. */
  onAgentFrame(value: Record<string, unknown>): void {
    if (value.method === undefined && value.id !== undefined) {
      const id = JSON.stringify(value.id);
      this.pending.delete(id);
      const prompted = this.prompts.get(id);
      if (prompted !== undefined) {
        this.prompts.delete(id);
        this.changed(prompted);
      }
    }
  }

  /** Whether a later prompt of its session opened before this one was answered. */
  wasReplaced(requestId: string | number): boolean {
    return this.replaced.has(JSON.stringify(requestId));
  }

  isLoading(sessionId: string): boolean {
    return [...this.pending.values()].includes(sessionId);
  }

  /**
   * The id of the session's open prompt, or null while nobody prompted it. Core can end a prompt whose
   * response never comes, but it tells the agent nothing: here that prompt stays open until the next one.
   */
  openPrompt(sessionId: string): string | null {
    return [...this.prompts].find(([, prompted]) => prompted === sessionId)?.[0] ?? null;
  }
}

/**
 * Splits the bytes of a stream into lines and passes each to `onLine`, whatever its size: a prompt can
 * hold images. The pieces of a line are joined once, so a long line costs linear time.
 */
export function sniffLines(onLine: (line: string) => void): (chunk: Buffer) => void {
  let pieces: Buffer[] = [];
  return (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(LF); end !== -1; end = chunk.indexOf(LF, start)) {
      const line = Buffer.concat([...pieces, chunk.subarray(start, end)]);
      pieces = [];
      start = end + 1;
      onLine(line.toString("utf8", 0, line.at(-1) === CR ? line.length - 1 : line.length));
    }
    if (start < chunk.length) {
      pieces.push(chunk.subarray(start));
    }
  };
}
