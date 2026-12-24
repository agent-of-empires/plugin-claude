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

import { isObject } from "../proxy-sdk/envelope.js";
import type { Emission, Frame, Interpreter, OverageStatus, RateLimit, RateLimitStatus } from "../proxy-sdk/index.js";
import type { LoadWindow } from "./load-window.js";

/** Core reads seconds past this (about year 5138) as milliseconds. */
const MILLIS_ABOVE = 100_000_000_000;
const MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const MAX_WINDOW_CHARS = 64;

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

/** While `loadWindow` says a session is loading, its frames are a replay and emit nothing. */
export function createRateLimit(loadWindow?: LoadWindow): Interpreter {
  return (frame: Frame): Emission[] => {
    const { value } = frame;
    if (value.method !== "session/update" || !isObject(value.params)) {
      return [];
    }
    const { sessionId, update } = value.params;
    if (typeof sessionId !== "string" || sessionId === "" || !isObject(update) || update.sessionUpdate !== "usage_update") {
      return [];
    }
    if (loadWindow?.isLoading(sessionId) || !isObject(update._meta)) {
      return [];
    }
    const rateLimit = rateLimitOf(update._meta["_claude/rateLimit"]);
    if (!rateLimit) {
      return [];
    }
    const { _meta: _, ...body } = update;
    return [{ sessionId, update: body, aoe: { ephemeral: true, rate_limit: rateLimit } }];
  };
}
