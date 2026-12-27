// Fixtures ported from core's rate_limit.rs `rate_limit_reset_windows` and notifications.rs
// `a_handled_rate_limit_skips_the_claude_meta_and_parks_once`.
import { describe, expect, it } from "vitest";
import { LoadWindow } from "../../src/interpreters/load-window";
import { createRateLimit, rateLimitOf } from "../../src/interpreters/rate-limit";
import type { Frame } from "../../src/proxy-sdk/index";
import { emissionsOf, expectValid } from "./fakes";

const SECS = 4_102_444_800; // 2100-01-01T00:00:00Z
const AT = "2100-01-01T00:00:00.000Z";

const usage = (meta: unknown, sessionId = "s1", kind = "usage_update"): Frame => {
  const value = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: kind, used: 1, size: 2, _meta: meta } } };
  return { value, raw: Buffer.from(JSON.stringify(value)) };
};

describe("rate_limit interpreter", () => {
  it("maps each _claude/rateLimit report like core", () => {
    const cases: Array<[Record<string, unknown>, unknown]> = [
      [{ status: "rejected", rateLimitType: "five_hour", resetsAt: SECS }, { status: "rejected", resets_at: AT, window: "five_hour", overage: null }],
      // core #3028: millisecond epochs normalize to seconds.
      [{ status: "rejected", resetsAt: SECS * 1000 }, { status: "rejected", resets_at: AT, window: null, overage: null }],
      [{ status: "allowed", resetsAt: SECS }, { status: "allowed", resets_at: AT, window: null, overage: null }],
      [{ status: "allowed_warning", resetsAt: SECS }, { status: "warning", resets_at: AT, window: null, overage: null }],
      [{ status: "rejected", resetsAt: SECS, overageStatus: "rejected" }, { status: "rejected", resets_at: AT, window: null, overage: "rejected" }],
      [{ status: "rejected", resetsAt: SECS, overageStatus: "allowed" }, { status: "rejected", resets_at: AT, window: null, overage: "allowed" }],
      [{ status: "rejected", resetsAt: SECS, overageStatus: "allowed_warning" }, { status: "rejected", resets_at: AT, window: null, overage: "allowed" }],
      // No reset: core keeps no window, and neither does a rejected primitive without one.
      [{ status: "rejected" }, { status: "rejected", resets_at: null, window: null, overage: null }],
      [{ status: "rejected", resetsAt: 0 }, { status: "rejected", resets_at: null, window: null, overage: null }],
      [{ status: "rejected", resetsAt: SECS + 0.9 }, { status: "rejected", resets_at: AT, window: null, overage: null }],
    ];
    for (const [info, want] of cases) {
      expect(rateLimitOf(info), JSON.stringify(info)).toEqual(want);
    }
  });

  it("ignores a report with no status", () => {
    expect(rateLimitOf({ resetsAt: SECS })).toBeNull();
    expect(rateLimitOf({ status: 1 })).toBeNull();
    expect(rateLimitOf("rejected")).toBeNull();
  });

  it("caps the window at 64 characters", () => {
    expect(rateLimitOf({ status: "allowed", rateLimitType: "w".repeat(70) })?.window).toBe("w".repeat(64));
  });

  it("emits on an ephemeral copy of the usage_update, without its _meta", () => {
    const out = emissionsOf(createRateLimit()(usage({ "_claude/rateLimit": { status: "rejected", rateLimitType: "five_hour", resetsAt: SECS }, other: 1 })));
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe("s1");
    expect(out[0].update).toEqual({ sessionUpdate: "usage_update", used: 1, size: 2 });
    expect(expectValid(out[0])).toMatchObject({ v: 4, ephemeral: true, rate_limit: { status: "rejected", resets_at: AT, window: "five_hour" } });
  });

  it("reads only a live usage_update that carries the meta", () => {
    const interpret = createRateLimit();
    const info = { "_claude/rateLimit": { status: "rejected", resetsAt: SECS } };
    expect(interpret(usage(info, "s1", "agent_message_chunk"))).toEqual([]);
    expect(interpret(usage({ other: 1 }))).toEqual([]);
    expect(interpret(usage(undefined))).toEqual([]);
    expect(interpret(usage(info, ""))).toEqual([]);
    const loading = new LoadWindow();
    loading.onClientLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId: "s1" } }));
    expect(createRateLimit(loading)(usage(info))).toEqual([]);
  });
});
