// Reads a usage limit from Claude's prose, ported from core: `rate_limit_from_agent_text`
// (src/acp/state.rs), and `status_window`, `status_reset` and `refine_window`
// (src/acp/acp_client/rate_limit.rs). For example:
//
//   You've hit your weekly limit · resets Nov 18, 12am (Europe/Berlin)

import type { RateLimit } from "../proxy-sdk/index.js";

/** Longest standalone limit notice, in characters. */
export const NOTICE_MAX_CHARS = 200;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A weekly window is the longest the text can name: a reset further out is misread. */
const MAX_AHEAD_MS = 8 * DAY_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
/** A reset this close behind is a window that just cleared, not one that rolls to tomorrow. */
const JUST_ELAPSED_MS = 600_000;
/** The two instants of a repeated local time lie at most this far apart. */
const FOLD_SPAN_MS = 2 * HOUR_MS;

const MODIFIER = "(?:5-hour|five-hour|session|daily|weekly|monthly|usage|opus)";
const NOTICE = new RegExp(`^(?:you've hit your(?:\\s+${MODIFIER})*\\s+limit|(?:claude (?:ai )?)?usage limit reached)$`);
/** The modifiers before "limit". The bounds keep a long error message linear. */
const NAMED = new RegExp(`\\b((?:${MODIFIER}\\s{1,8}){1,8})limit\\b`, "i");
const RESET = /^(?:([a-z]{3})[a-z]* +(\d{1,2})(?:, | at ))?(\d{1,2})(?::(\d{1,2}))?(am|pm) \(([^()]{1,64})\)/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Whether `text` is one limit sentence and nothing else. */
export function isLimitNotice(text: string): boolean {
  const line = text.trim();
  // The first check is on UTF-16 units, at most two a character, so a long text is not spread.
  if (line.includes("\n") || line.length > NOTICE_MAX_CHARS * 2 || [...line].length > NOTICE_MAX_CHARS) {
    return false;
  }
  const clause = line.toLowerCase().replaceAll("\u2019", "'").split(/[·∙|]/, 1)[0].trim();
  return NOTICE.test(clause) && !proseAfterReset(line);
}

/** Whether words follow the reset's zone without a separator: core reads past them, but the line is then more than a notice. */
function proseAfterReset(line: string): boolean {
  const at = line.lastIndexOf("resets ");
  const rest = at < 0 ? "" : line.slice(at + "resets ".length);
  const match = RESET.exec(rest);
  return match !== null && !/^\s*\.?\s*(?:[·∙|]|$)/.test(rest.slice(match[0].length));
}

/** Claude's `rateLimitType` for the window the prose names. It has none for a daily, monthly or plain usage limit. */
function windowOf(prose: string): string | null {
  const name = NAMED.exec(prose)?.[1].toLowerCase() ?? "";
  if (name.includes("opus")) {
    return "seven_day_opus";
  }
  if (name.includes("weekly")) {
    return "seven_day";
  }
  return /-hour|session/.test(name) ? "five_hour" : null;
}

/** Converts an instant to the zone's wall clock, as if that were UTC. Null for an unknown zone. */
function wallClock(timeZone: string): ((ms: number) => number) | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    return null;
  }
  return (ms) => {
    const part = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
  };
}

/** The next instant the text's "resets [Mon D, ]H[:MM]am|pm (Zone)" names, in epoch milliseconds. */
function resetOf(prose: string, now: number): number | null {
  const at = prose.lastIndexOf("resets ");
  const match = at < 0 ? null : RESET.exec(prose.slice(at + "resets ".length));
  if (!match) {
    return null;
  }
  const [, monthName, dayText, hourText, minuteText, half, zone] = match;
  const hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  const wall = wallClock(zone);
  if (hour < 1 || hour > 12 || minute > 59 || !wall) {
    return null;
  }
  const clock = ((hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0)) * HOUR_MS + minute * 60_000;
  const today = Math.floor(wall(now) / DAY_MS) * DAY_MS;
  let days = [today - DAY_MS, today, today + DAY_MS];
  if (monthName) {
    const month = MONTHS.indexOf(monthName.toLowerCase());
    const day = Number(dayText);
    const year = new Date(today).getUTCFullYear();
    // Date.UTC rolls an impossible date over, for example Feb 30 to Mar 2.
    days = [year - 1, year, year + 1].map((y) => Date.UTC(y, month, day)).filter((d) => new Date(d).getUTCMonth() === month && new Date(d).getUTCDate() === day);
  }
  // Each wall time under the zone's offsets a day before and after it: a repeated time is both of
  // its instants, and one the clocks skip matches neither.
  const instants = days.flatMap((day) => {
    const local = day + clock;
    const offsets = new Set([local - DAY_MS, local + DAY_MS].map((ms) => wall(ms) - ms));
    return [...offsets].map((offset) => local - offset).filter((ms) => wall(ms) === local);
  });
  const next = Math.min(...instants.filter((ms) => ms > now));
  const elapsed = Math.max(...instants.filter((ms) => ms <= now && now - ms < JUST_ELAPSED_MS));
  // Only the other instant of a repeated local time can still be ahead of one just gone.
  if (Number.isFinite(elapsed) && next - elapsed > FOLD_SPAN_MS) {
    return null;
  }
  return next - now <= MAX_AHEAD_MS ? next : null;
}

/** The rejected window the prose names with no reset, for a sentence whose reset cannot be read. */
export function limitWithoutReset(prose: string): RateLimit {
  return { status: "rejected", resets_at: null, window: windowOf(prose), overage: null };
}

/** The rejected window the prose names, or null when its reset cannot be read. */
export function limitFromText(prose: string, now: number): RateLimit | null {
  const window = windowOf(prose);
  const reset = resetOf(prose, now);
  if (reset === null || (window === "five_hour" && reset - now > FIVE_HOURS_MS)) {
    return null;
  }
  return { status: "rejected", resets_at: new Date(reset).toISOString(), window, overage: null };
}
