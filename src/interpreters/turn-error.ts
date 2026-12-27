// Claude's failed turn as the v4 `turn_error` primitive, ported from core's reading of a
// `session/prompt` error (src/acp/acp_client/rate_limit.rs `classify_rate_limit_error` and
// `flattened_error`, and connection/notifications.rs `prompt_needs_auth`):
//
//   code -32000 and "authentication required" in the message     -> auth_required (wins)
//   errorKind "rate_limit"                                        -> rate_limit
//   errorKind "billing_error"                                     -> billing
//   errorKind "overloaded" / "server_error"                       -> overloaded / server_error
//
// `errorKind` is read from the error's `data`, else from the JSON object a flattened message
// ends with. Any other error sends nothing and stays a plain error. Core reads the primitive
// only before the error response, so it rides on an ephemeral frame queued ahead of it.
//
// The primitive has no reset time, and core no longer reads one from the text. So a `rate_limit`
// error also carries its window, unless Claude reported one already: from the quota report in its
// `data.rateLimit` (a turn refused before its first usage sends no other), else from its prose.

import { isObject } from "../proxy-sdk/envelope.js";
import { limitFromText } from "./limit-text.js";
import { rateLimitOf, TurnLimits } from "./rate-limit.js";
import type { Emission, PromptErrorInterpreter, PromptFailure, RateLimit, TurnError, TurnErrorKind } from "../proxy-sdk/index.js";

/** ACP's `AUTH_REQUIRED` error code. */
const AUTH_REQUIRED = -32000;

const KINDS: Record<string, TurnErrorKind> = {
  rate_limit: "rate_limit",
  billing_error: "billing",
  overloaded: "overloaded",
  server_error: "server_error",
};

/** The kind an adapter-supplied `errorKind` names. Own keys only, so `constructor` or `__proto__` map to nothing. */
function kindOf(errorKind: string): TurnErrorKind | undefined {
  return Object.hasOwn(KINDS, errorKind) ? KINDS[errorKind] : undefined;
}

function isEscaped(message: string, at: number): boolean {
  let start = at;
  while (message[start - 1] === "\\") {
    start--;
  }
  return (at - start) % 2 === 1;
}

/** Where the `{` that pairs with the message's last `}` is, or -1. Only that one can open an object running to the end. */
function trailingObjectStart(message: string): number {
  let depth = 0;
  let inString = false;
  for (let at = message.lastIndexOf("}"); at >= 0; at--) {
    const char = message[at];
    if (char === '"') {
      if (!isEscaped(message, at)) {
        inString = !inString;
      }
    } else if (!inString && char === "}") {
      depth++;
    } else if (!inString && char === "{" && --depth === 0) {
      return at;
    }
  }
  return -1;
}

/** The prose before the JSON object a message ends with, and that object's string `errorKind`. */
function flattened(message: string): { prose: string; kind: string } | null {
  const at = trailingObjectStart(message);
  if (at < 0) {
    return null;
  }
  let data: unknown;
  try {
    data = JSON.parse(message.slice(at));
  } catch {
    return null;
  }
  if (!isObject(data) || typeof data.errorKind !== "string") {
    return null;
  }
  return { prose: message.slice(0, at).replace(/(?<![:\s])[:\s]+$/, ""), kind: data.errorKind };
}

/** The turn error a `session/prompt` error names, or null for a plain error. */
export function turnErrorOf(error: Record<string, unknown>): TurnError | null {
  const message = typeof error.message === "string" ? error.message : "";
  if (error.code === AUTH_REQUIRED && message.toLowerCase().includes("authentication required")) {
    return { kind: "auth_required", message };
  }
  const data = error.data;
  if (data != null) {
    const kind = isObject(data) && typeof data.errorKind === "string" ? kindOf(data.errorKind) : undefined;
    return kind ? { kind, message } : null;
  }
  const split = flattened(message);
  const kind = split ? kindOf(split.kind) : undefined;
  return split && kind ? { kind, message: split.prose } : null;
}

/** The closed window a `rate_limit` error names, or null when it gives no future reset. */
function windowOf(error: Record<string, unknown>, message: string, now: number): RateLimit | null {
  const report = isObject(error.data) ? rateLimitOf(error.data.rateLimit) : null;
  if (report?.status === "rejected" && report.overage !== "allowed" && report.resets_at && Date.parse(report.resets_at) > now) {
    return report;
  }
  return limitFromText(message, now);
}

export function createTurnError(limits: TurnLimits = new TurnLimits()): PromptErrorInterpreter {
  return ({ sessionId, requestId, error }: PromptFailure): Emission[] => {
    const turnError = turnErrorOf(error);
    if (!turnError) {
      return [];
    }
    // A replaced prompt's late error says nothing about the quota of the prompt that runs now.
    const current = !limits.loadWindow?.wasReplaced(requestId);
    const window = turnError.kind === "rate_limit" && current && !limits.reported(sessionId) ? windowOf(error, turnError.message ?? "", limits.now()) : null;
    return [
      {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
        aoe: { ephemeral: true, ...(window && { rate_limit: window }), turn_error: turnError },
      },
    ];
  };
}
