// Fixtures ported from core's rate_limit.rs `rate_limit_reset_windows` and notifications.rs
// `a_handled_rate_limit_skips_the_claude_meta_and_parks_once`.
import { describe, expect, it } from "vitest";
import { LoadWindow } from "../../src/interpreters/load-window";
import { createRateLimit, rateLimitOf, TurnLimits } from "../../src/interpreters/rate-limit";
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
    expect(createRateLimit(new TurnLimits(loading))(usage(info))).toEqual([]);
  });
});

// Core: rate_limit.rs `agent_turn_text_parks_only_a_lone_limit_sentence`.
describe("a limit that comes only as text", () => {
  const NOW = Date.parse("2026-11-16T10:00:00Z");
  const NOTICE = "You've hit your 5-hour limit · resets 1pm (UTC)";
  const REJECTED = { status: "rejected", resets_at: "2026-11-16T13:00:00.000Z", window: "five_hour", overage: null };
  const TAKEN_BACK = { status: "allowed", resets_at: null, window: "five_hour", overage: null };

  const update = (body: Record<string, unknown>, sessionId = "s1"): Frame => {
    const value = { jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } };
    return { value, raw: Buffer.from(JSON.stringify(value)) };
  };
  const text = (chunk: string, sessionId?: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }, sessionId);
  const tool = update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Bash" });
  const user = update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } });
  const done = update({ sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: 1, currency: "USD" } });
  const report = (status: string, rateLimitType: string, resetsAt = SECS) => usage({ "_claude/rateLimit": { status, rateLimitType, resetsAt } });

  const setup = () => {
    const window = new LoadWindow();
    let clock = NOW;
    const wait = (ms: number) => (clock += ms);
    const interpret = createRateLimit(new TurnLimits(window, () => clock));
    const sent = (...frames: Frame[]) => frames.flatMap((f) => interpret(f)).map((e) => {
        expectValid(e);
        return e.aoe.rate_limit;
      });
    const prompt = (id: number) => window.onClientLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "s1", prompt: [] } }));
    const answer = (id: number) => window.onAgentFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return { interpret, sent, prompt, answer, wait };
  };

  it("sends the window on an ephemeral frame, and dates it once the sentence names its reset", () => {
    const { interpret } = setup();
    expect(interpret(text("\n You've hit your 5-hour limit")).map((e) => e.aoe.rate_limit)).toEqual([{ ...REJECTED, resets_at: null }]);
    const out = interpret(text(" · resets 1pm (UTC)"));
    expect(out).toHaveLength(1);
    expect(out[0].update).toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
    expect(expectValid(out[0])).toMatchObject({ ephemeral: true, rate_limit: REJECTED });
  });

  it("keeps the window through the end of the turn and a restated message", () => {
    const { sent } = setup();
    expect(sent(text(NOTICE), text(NOTICE), text(" · out of usage credits"), done)).toEqual([REJECTED, REJECTED, REJECTED]);
  });

  it("ignores a restated message that starts with white space", () => {
    const { sent } = setup();
    expect(sent(text(`\n ${NOTICE}`), text(`\n ${NOTICE}`))).toEqual([REJECTED, REJECTED]);
  });

  it("sends Claude's rejection with no reset again after taking the window back", () => {
    const bare = { status: "rejected", resets_at: null, window: "five_hour", overage: null };
    const unreported = report("rejected", "five_hour", 0);
    expect(setup().sent(text(NOTICE), unreported, tool)).toEqual([REJECTED, bare, TAKEN_BACK, bare]);
    expect(setup().sent(unreported, text(NOTICE), tool)).toEqual([bare, REJECTED, TAKEN_BACK, bare]);
    // A later report of the window replaces it.
    for (const later of [report("allowed", "five_hour"), report("rejected", "five_hour", 1)]) {
      const out = setup().sent(unreported, later, text(NOTICE), tool);
      expect(out.slice(2)).toEqual([REJECTED, TAKEN_BACK]);
    }
    // Another window's report stays where it is.
    expect(setup().sent(report("rejected", "seven_day", 0), text(NOTICE), tool).slice(1)).toEqual([REJECTED, TAKEN_BACK]);
  });

  it("keeps Claude's report of a window that stays sent past the end of its turn", () => {
    const bare = { status: "rejected", resets_at: null, window: "five_hour", overage: null };
    const unreported = report("rejected", "five_hour", 0);
    expect(setup().sent(text(NOTICE), unreported, done, tool)).toEqual([REJECTED, bare, TAKEN_BACK, bare]);
    const { sent, wait } = setup();
    expect(sent(text(NOTICE), unreported)).toEqual([REJECTED, bare]);
    wait(120_000);
    expect(sent(tool)).toEqual([TAKEN_BACK, bare]);
    // With no window sent for it, a report ends with its turn.
    expect(setup().sent(report("rejected", "seven_day", 0), done, text("You've hit your weekly limit"), tool)).toHaveLength(3);
  });

  it("takes the sent window back before it sends another window's", () => {
    const weekly = { status: "rejected", resets_at: null, window: "seven_day", overage: null };
    for (const [notice, sent] of [
      ["You've hit your weekly limit", weekly],
      ["You've hit your weekly limit · resets 3pm (UTC)", { ...weekly, resets_at: "2026-11-16T15:00:00.000Z" }],
    ] as const) {
      expect(setup().sent(text(NOTICE), done, text(notice), tool)).toEqual([REJECTED, TAKEN_BACK, sent, { ...TAKEN_BACK, window: "seven_day" }]);
    }
  });

  it("takes the window back when the turn goes on", () => {
    for (const next of [text("\n\nThen the build passed."), tool, user]) {
      const { sent } = setup();
      expect(sent(text(NOTICE), next, text(NOTICE))).toEqual([REJECTED, TAKEN_BACK]);
    }
  });

  it("sends nothing after other output, and starts over at the next turn", () => {
    for (const before of [text("Build passed. "), text("x".repeat(801)), tool, user]) {
      const { sent } = setup();
      expect(sent(before, text(NOTICE), done, text(NOTICE))).toEqual([REJECTED]);
    }
  });

  it("does not count a sentence next to content that is not text", () => {
    const image = update({ sessionUpdate: "agent_message_chunk", content: { type: "image", data: "aGk=", mimeType: "image/png" } });
    expect(setup().sent(image, text(NOTICE))).toEqual([]);
    expect(setup().sent(text(NOTICE), image)).toEqual([REJECTED, TAKEN_BACK]);
    // What Claude reported itself stays.
    expect(setup().sent(report("rejected", "seven_day"), image)).toHaveLength(1);
  });

  it("starts over after a prompt that sent no update", () => {
    const { sent, prompt, answer } = setup();
    expect(sent(text("Working."))).toEqual([]);
    prompt(1);
    answer(1);
    expect(sent(text(NOTICE))).toEqual([REJECTED]);
  });

  it("starts over after a turn that stalled, as core does after two minutes", () => {
    for (const before of [text("Working."), tool]) {
      const { sent, wait } = setup();
      expect(sent(before)).toEqual([]);
      wait(119_999);
      expect(sent(text(NOTICE))).toEqual([]);
      wait(120_000);
      expect(sent(text(NOTICE))).toEqual([REJECTED]);
    }
  });

  it("stops at endless white space", () => {
    expect(setup().sent(text(NOTICE), text(" ".repeat(900)), text(" "))).toEqual([REJECTED, TAKEN_BACK]);
  });

  it("sends a window with no reset when it cannot read one, and takes it back", () => {
    const bare = { status: "rejected", resets_at: null, window: null, overage: null };
    const taken = { status: "allowed", resets_at: null, window: null, overage: null };
    // The last one's reset has just passed.
    for (const notice of ["You've hit your limit", "You've hit your limit · resets 3pm", "You've hit your limit · resets 10am (UTC)"]) {
      expect(setup().sent(text(notice), tool)).toEqual([bare, taken]);
    }
    // A five-hour window cannot reset this far out.
    expect(setup().sent(text("You've hit your 5-hour limit · resets 6pm (UTC)"))).toEqual([{ ...REJECTED, resets_at: null }]);
    // Claude's own closed window still wins.
    expect(setup().sent(report("rejected", "seven_day"), text("You've hit your limit"))).toHaveLength(1);
  });

  it("reads no text of a prompted turn, and reads it again once that ended", () => {
    const { sent, prompt, answer } = setup();
    prompt(1);
    expect(sent(text(NOTICE), done, text(NOTICE))).toEqual([]);
    answer(1);
    expect(sent(text(NOTICE))).toEqual([REJECTED]);
  });

  it("lets a reported rejection win over the text", () => {
    const weekly = { status: "rejected", resets_at: AT, window: "seven_day", overage: null };
    const fiveHour = { ...weekly, window: "five_hour" };
    expect(setup().sent(report("rejected", "seven_day"), text(NOTICE))).toEqual([weekly]);
    expect(setup().sent(text(NOTICE), report("rejected", "seven_day"))).toEqual([REJECTED, weekly, TAKEN_BACK]);
    // The report replaced the text's window, so taking that back would drop the report.
    expect(setup().sent(text(NOTICE), report("rejected", "five_hour"), tool)).toEqual([REJECTED, fiveHour]);
    // One that has reset or recovered does not count.
    expect(setup().sent(text(NOTICE), report("rejected", "seven_day", 1), tool).at(-1)).toEqual(TAKEN_BACK);
    expect(setup().sent(text(NOTICE), report("rejected", "seven_day", 1))).toHaveLength(2);
    expect(setup().sent(report("rejected", "seven_day", 1), text(NOTICE)).at(-1)).toEqual(REJECTED);
    expect(setup().sent(report("rejected", "seven_day"), report("allowed", "seven_day"), text(NOTICE)).at(-1)).toEqual(REJECTED);
  });

  it("keeps sessions apart", () => {
    const { sent } = setup();
    expect(sent(text("Working.", "s2"), text(NOTICE))).toEqual([REJECTED]);
  });
});
