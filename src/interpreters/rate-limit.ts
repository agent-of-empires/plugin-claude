// Claude's quota report as the v4 `rate_limit` primitive, ported from core's reading of a
// `usage_update`'s `_meta["_claude/rateLimit"]` (src/acp/acp_client/rate_limit.rs,
// `rate_limit_rejection_from_meta` and `record_rate_limit_report`):
//
//   status           "rejected" -> rejected, "allowed_warning" -> warning, any other -> allowed
//   resetsAt         epoch seconds (milliseconds above 1e11) -> resets_at, RFC 3339
//   rateLimitType    -> window
//   overageStatus    "allowed" or "allowed_warning" -> allowed, "rejected" -> rejected
//
// The primitive rides on an `ephemeral` copy of the adapter's update without its `_meta`, so
// the usage numbers do not reach the reducer twice.
//
// Claiming `rate_limit` also turns off core's reading of a limit that comes only as text
// (`AgentTurnText`): a turn nobody prompted, whose whole output is one limit sentence. Such a
// sentence becomes a rejected window too, taken back when the turn goes on. One whose reset
// cannot be read, or has just passed, names none, and core parks it on its unknown-reset
// schedule. Core 1.31.0 ignores a rejected window with no reset (agent-of-empires#8047).

import { isObject } from "../proxy-sdk/envelope.js";
import type { Emission, Frame, Interpreter, OverageStatus, RateLimit, RateLimitStatus } from "../proxy-sdk/index.js";
import { isLimitNotice, limitFromText, limitWithoutReset, NOTICE_MAX_CHARS } from "./limit-text.js";
import type { LoadWindow } from "./load-window.js";

/** Core reads seconds past this (about year 5138) as milliseconds. */
const MILLIS_ABOVE = 100_000_000_000;
const MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const MAX_WINDOW_CHARS = 64;
/** Core ends a turn nobody prompted after this long without a frame (`BETWEEN_PROMPT_STALL_GRACE`). */
const STALL_MS = 120_000;

function status(value: string): RateLimitStatus {
  return value === "rejected" ? "rejected" : value === "allowed_warning" ? "warning" : "allowed";
}

/** A positive epoch as RFC 3339, or null: core keeps no reset for zero, a negative or a non-number. */
function resetsAt(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const raw = Math.trunc(value);
  if (raw <= 0) {
    return null;
  }
  const ms = (raw > MILLIS_ABOVE ? Math.trunc(raw / 1000) : raw) * 1000;
  return ms <= MAX_MS ? new Date(ms).toISOString() : null;
}

function overage(value: unknown): OverageStatus | null {
  if (value === "allowed" || value === "allowed_warning") {
    return "allowed";
  }
  return value === "rejected" ? "rejected" : null;
}

/** The primitive for one `_claude/rateLimit` value, or null when it names no status (core then changes nothing). */
export function rateLimitOf(info: unknown): RateLimit | null {
  if (!isObject(info) || typeof info.status !== "string") {
    return null;
  }
  const window = typeof info.rateLimitType === "string" && info.rateLimitType !== "" ? [...info.rateLimitType].slice(0, MAX_WINDOW_CHARS).join("") : null;
  return { status: status(info.status), resets_at: resetsAt(info.resetsAt), window, overage: overage(info.overageStatus) };
}

interface Turn {
  /** The prompt that owns the turn, or null when nobody prompted it. */
  prompt: string | null;
  /** The session's prompt generation when the turn started. */
  generation: number;
  /** Reset of each window Claude reported rejected, as core keeps them. */
  rejected: Map<string, number>;
  /** Claude's rejected reports that name no reset, by window. */
  undated: Map<string, RateLimit>;
  /** The agent text so far; null once the turn cannot be a lone limit sentence. */
  text: string | null;
  /** The window sent for that sentence. */
  sent: RateLimit | null;
  /** When the last frame came. */
  seen: number;
}

/** What each session's current turn has shown of its limits. Shared with the turn-error interpreter. */
export class TurnLimits {
  private readonly turns = new Map<string, Turn>();

  constructor(
    readonly loadWindow?: LoadWindow,
    readonly now: () => number = Date.now,
  ) {}

  /** The session's turn, started over once a prompt has opened or ended. */
  turn(sessionId: string): Turn {
    const prompt = this.loadWindow?.openPrompt(sessionId) ?? null;
    const generation = this.loadWindow?.generation(sessionId) ?? 0;
    let turn = this.turns.get(sessionId);
    if (!turn || turn.generation !== generation) {
      turn = { prompt, generation, rejected: new Map(), undated: new Map(), text: prompt === null ? "" : null, sent: null, seen: this.now() };
      this.turns.set(sessionId, turn);
    }
    return turn;
  }

  /** Whether Claude reported a window that is still closed: its reset is the authority over any text. */
  reported(sessionId: string): boolean {
    const now = this.now();
    return [...this.turn(sessionId).rejected.values()].some((reset) => reset > now);
  }
}

/**
 * The next frame starts another turn that nobody prompted. The window stays sent: core parks on it
 * a moment later. It can still be taken back, so Claude's report of that window stays too.
 */
function startOver(turn: Turn): void {
  turn.rejected.clear();
  for (const window of turn.undated.keys()) {
    if (!turn.sent || (turn.sent.window ?? "") !== window) {
      turn.undated.delete(window);
    }
  }
  turn.text = "";
}

/** Takes the sentence's window back, if one was sent. That drops Claude's report of the window too, so one with no reset goes again. */
function takeBack(turn: Turn): RateLimit[] {
  const { sent } = turn;
  if (!sent) {
    return [];
  }
  turn.sent = null;
  const allowed: RateLimit = { status: "allowed", resets_at: null, window: sent.window, overage: null };
  const report = turn.undated.get(sent.window ?? "");
  return report ? [allowed, report] : [allowed];
}

/** Records a report by core's rules (`record_primitive_rate_limit`). Returns what the text window needs in turn. */
function record(turn: Turn, report: RateLimit, now: number): RateLimit[] {
  const window = report.window ?? "";
  const rejected = report.status === "rejected" && report.overage !== "allowed";
  if (rejected && !report.resets_at) {
    // It replaces no reset core keeps, so a window sent for the text still stands.
    turn.undated.set(window, report);
    return [];
  }
  turn.undated.delete(window);
  if (turn.sent && (turn.sent.window ?? "") === window) {
    // Core keeps one reset per window, and the report has just replaced it.
    turn.sent = null;
  }
  if (!rejected) {
    turn.rejected.delete(window);
    return [];
  }
  const reset = Date.parse(report.resets_at as string);
  turn.rejected.set(window, reset);
  return reset > now ? takeBack(turn) : [];
}

/** Reads one more chunk of agent text. */
function readText(turn: Turn, chunk: string, limits: TurnLimits, sessionId: string): RateLimit[] {
  if (turn.text === null) {
    return [];
  }
  // The adapter can restate the whole message after streaming it; core drops that copy.
  if (turn.text === "" || chunk.trimStart() !== turn.text) {
    turn.text += turn.text === "" ? chunk.trimStart() : chunk;
  }
  if (turn.text.length > NOTICE_MAX_CHARS * 4) {
    turn.text = null;
    return takeBack(turn);
  }
  if (!isLimitNotice(turn.text)) {
    // It may still be streaming in.
    return takeBack(turn);
  }
  if (limits.reported(sessionId)) {
    return [];
  }
  const limit = limitFromText(turn.text, limits.now()) ?? limitWithoutReset(turn.text);
  // Only one sent window can be taken back, so another window's goes first.
  const replaced = turn.sent && (turn.sent.window ?? "") !== (limit.window ?? "") ? takeBack(turn) : [];
  turn.sent = limit;
  return [...replaced, limit];
}

/** While the load window says a session is loading, its frames are a replay and emit nothing. */
export function createRateLimit(limits: TurnLimits = new TurnLimits()): Interpreter {
  return (frame: Frame): Emission[] => {
    const { value } = frame;
    if (value.method !== "session/update" || !isObject(value.params)) {
      return [];
    }
    const { sessionId, update } = value.params;
    if (typeof sessionId !== "string" || sessionId === "" || !isObject(update) || limits.loadWindow?.isLoading(sessionId)) {
      return [];
    }
    const turn = limits.turn(sessionId);
    const now = limits.now();
    if (turn.prompt === null && now - turn.seen >= STALL_MS) {
      startOver(turn);
    }
    turn.seen = now;
    const signal = (rateLimit: RateLimit): Emission => ({
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
      aoe: { ephemeral: true, rate_limit: rateLimit },
    });
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const { content } = update;
        if (isObject(content) && typeof content.text === "string") {
          return readText(turn, content.text, limits, sessionId).map(signal);
        }
        // An image or other content: the sentence is not the whole output.
        turn.text = null;
        return takeBack(turn).map(signal);
      }
      case "tool_call":
      case "user_message_chunk":
        turn.text = null;
        return takeBack(turn).map(signal);
      case "usage_update": {
        const { _meta: meta, ...body } = update;
        const rateLimit = isObject(meta) ? rateLimitOf(meta["_claude/rateLimit"]) : null;
        const after = rateLimit ? record(turn, rateLimit, now) : [];
        if (update.cost != null && turn.prompt === null) {
          startOver(turn);
        }
        return rateLimit ? [{ sessionId, update: body, aoe: { ephemeral: true, rate_limit: rateLimit } }, ...after.map(signal)] : [];
      }
      default:
        return [];
    }
  };
}
