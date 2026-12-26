// Fixtures ported from core's state.rs `usage_limit_is_read_only_from_a_lone_limit_sentence` and
// rate_limit.rs `status_reset_reads_the_stated_zone`.
import { describe, expect, it } from "vitest";
import { isLimitNotice, limitFromText } from "../../src/interpreters/limit-text";

/** Monday, 11:00 in Europe/Berlin. */
const NOW = "2026-11-16T10:00:00Z";
const reset = (text: string, now = NOW) => limitFromText(text, Date.parse(now))?.resets_at?.replace(".000Z", "Z") ?? null;

describe("isLimitNotice", () => {
  it.each<[string, boolean]>([
    ["You've hit your 5-hour limit · resets 10pm (America/New_York) · out of usage credits", true],
    ["You\u2019ve hit your weekly limit ∙ resets Nov 18, 12am", true],
    ["  You've hit your limit · resets 3pm\n", true],
    ["You've hit your weekly Opus limit · resets Mon", true],
    ["Context limit reached", false],
    ["You've hit your context limit", false],
    ["You've hit your token limit · try a shorter prompt", false],
    ["No usage limit reached", false],
    ["Claude AI usage limit not reached", false],
    ["Claude AI usage limit reached|1700000000", true],
    ["Claude usage limit reached", true],
    ["Usage limit reached", true],
    ["You've hit your limit on retries; trying another approach.", false],
    ["I fixed the rate limit handling.", false],
    ["You've hit your limit · resets 3pm\n\nThen the build passed.", false],
    [`You've hit your limit · ${"x".repeat(200)}`, false],
    ["", false],
    ["You've hit your limit · resets 3pm (Europe/Berlin) and then the build passed.", false],
    ["You've hit your limit · resets 3pm (Europe/Berlin).", true],
    ["You've hit your limit · resets 3pm (Europe/Berlin) · out of usage credits", true],
  ])("%j: %s", (text, want) => {
    expect(isLimitNotice(text)).toBe(want);
  });
});

describe("limitFromText", () => {
  const weekly = "Internal error: You've hit your weekly limit";

  it.each<[string, string | null]>([
    [`${weekly} · resets Nov 18, 12am (Europe/Berlin)`, "2026-11-17T23:00:00Z"],
    [`${weekly} · resets Nov 18 at 12am (Europe/Berlin)`, "2026-11-17T23:00:00Z"],
    [`${weekly} · resets 12am (Europe/Berlin)`, "2026-11-16T23:00:00Z"],
    [`${weekly} · resets Nov 17, 11pm (UTC)`, "2026-11-17T23:00:00Z"],
    // A time already past today means tomorrow.
    [`${weekly} · resets 9:20am (Europe/Berlin)`, "2026-11-17T08:20:00Z"],
    // Further out than a weekly window is a misread, not a reset.
    ["weekly limit · resets Jan 2, 12am (UTC)", null],
    ["usage limit reached", null],
    ["You've hit your weekly limit", null],
    ["weekly limit · resets 6pm", null],
    ["weekly limit · resets 6pm (Mars/Olympus)", null],
    ["weekly limit · resets 25pm (UTC)", null],
    ["weekly limit · resets 6:75pm (UTC)", null],
    ["weekly limit · resets soon (UTC)", null],
    ["weekly limit · resets Foo 17, 6pm (UTC)", null],
    ["weekly limit · resets Nov 31, 6pm (UTC)", null],
  ])("%s: %s", (text, want) => {
    expect(reset(text)).toBe(want);
  });

  it.each<[string, string | null]>([
    ["5-hour", "five_hour"],
    ["Five-hour", "five_hour"],
    ["session usage", "five_hour"],
    ["weekly", "seven_day"],
    ["weekly  usage", "seven_day"],
    ["weekly Opus", "seven_day_opus"],
    ["Opus weekly", "seven_day_opus"],
    ["Opus", "seven_day_opus"],
    ["usage", null],
    ["daily", null],
    ["monthly", null],
  ])("classifies a %s limit as %s", (name, window) => {
    const text = `You've hit your ${name} limit · resets 1pm (UTC)`;
    expect(isLimitNotice(text)).toBe(true);
    expect(limitFromText(text, Date.parse(NOW))).toMatchObject({ status: "rejected", window });
    // Eight hours ahead: too far for a five-hour window, however it is spelled.
    expect(reset(`You've hit your ${name} limit · resets 6pm (UTC)`) === null).toBe(window === "five_hour");
  });

  it("classifies a long message in linear time", () => {
    const start = performance.now();
    expect(reset("weekly ".repeat(50_000))).toBeNull();
    expect(reset(`weekly${" ".repeat(200_000)}`)).toBeNull();
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("names the window, and gives a five-hour one no reset it cannot reach", () => {
    const at = Date.parse(NOW);
    expect(limitFromText("You've hit your 5-hour limit · resets 3pm (Europe/Berlin)", at)).toEqual({
      status: "rejected",
      resets_at: "2026-11-16T14:00:00.000Z",
      window: "five_hour",
      overage: null,
    });
    expect(limitFromText("You've hit your session limit · resets 3pm (Europe/Berlin)", at)?.window).toBe("five_hour");
    expect(limitFromText("You've hit your session limit · resets 6:30pm (Europe/Berlin)", at)).toBeNull();
    expect(limitFromText(`${weekly} · resets 3pm (UTC)`, at)?.window).toBe("seven_day");
    expect(limitFromText("You've hit your limit · resets 6:30pm (Europe/Berlin)", at)).toMatchObject({ window: null, resets_at: "2026-11-16T17:30:00.000Z" });
  });

  it("does not roll a reset that just passed to tomorrow", () => {
    expect(reset("limit · resets 10am (UTC)", "2026-11-16T10:00:00Z")).toBeNull();
    expect(reset("limit · resets 10am (UTC)", "2026-11-16T10:09:59Z")).toBeNull();
    expect(reset("limit · resets 10am (UTC)", "2026-11-16T10:10:00Z")).toBe("2026-11-17T10:00:00Z");
  });

  it("reads a date across the new year", () => {
    expect(reset("weekly limit · resets Jan 2, 12am (UTC)", "2026-12-30T10:00:00Z")).toBe("2027-01-02T00:00:00Z");
  });

  it("follows the zone's clock changes", () => {
    const dated = (when: string) => `weekly limit · resets ${when} (America/New_York)`;
    // 2026-11-01: 1:30am comes twice, at 05:30Z and at 06:30Z.
    expect(reset(dated("Nov 1, 1:30am"), "2026-10-31T12:00:00Z")).toBe("2026-11-01T05:30:00Z");
    expect(reset(dated("Nov 1, 1:30am"), "2026-11-01T05:35:00Z")).toBe("2026-11-01T06:30:00Z");
    // 2026-03-08: the clocks skip 2:30am.
    expect(reset(dated("Mar 8, 2:30am"), "2026-03-07T12:00:00Z")).toBeNull();
    expect(reset(dated("Mar 8, 3:30am"), "2026-03-07T12:00:00Z")).toBe("2026-03-08T07:30:00Z");
  });

  it("reads a long text in linear time", () => {
    const started = performance.now();
    for (const text of ["resets ".repeat(100_000), `resets ${"a".repeat(500_000)}`, `resets Nov ${" ".repeat(500_000)}`, `resets 6pm (${"x".repeat(500_000)}`]) {
      expect(reset(text)).toBeNull();
      expect(isLimitNotice(text)).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
