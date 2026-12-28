// Fixtures ported from core's rate_limit.rs (`only_account_level_error_kinds_park`,
// `classify_rate_limit_error_cases`) and notifications.rs (`a_turn_error_decides_auth_and_limits`,
// `a_sign_in_failure_is_not_reported_as_a_limit`).
import { describe, expect, it } from "vitest";
import { LoadWindow } from "../../src/interpreters/load-window";
import { createRateLimit, TurnLimits } from "../../src/interpreters/rate-limit";
import { createTurnError, turnErrorOf } from "../../src/interpreters/turn-error";
import { expectValid } from "./fakes";

const err = (message: string, data?: unknown, code = -32603) => ({ code, message, ...(data !== undefined && { data }) });

describe("turn_error interpreter", () => {
  it("maps the adapter's errorKind like core", () => {
    const cases: Array<[string, string | null]> = [
      ["rate_limit", "rate_limit"],
      ["billing_error", "billing"],
      ["overloaded", "overloaded"],
      ["server_error", "server_error"],
      ["authentication_failed", null],
      ["invalid_request", null],
      ["max_output_tokens", null],
      ["internal", null],
      ["unknown", null],
    ];
    for (const [errorKind, kind] of cases) {
      const direct = turnErrorOf(err("Credit balance is too low", { errorKind }));
      const flat = turnErrorOf(err(`boom: {"errorKind":"${errorKind}"}`));
      expect(direct?.kind ?? null, errorKind).toBe(kind);
      expect(flat?.kind ?? null, `flattened ${errorKind}`).toBe(kind);
    }
  });

  it("keeps the error text as the message, without a flattened message's JSON", () => {
    expect(turnErrorOf(err("You've hit your limit", { errorKind: "rate_limit" }))).toEqual({ kind: "rate_limit", message: "You've hit your limit" });
    expect(turnErrorOf(err('Agent connection failed: Internal error: limit: {\n  "errorKind":"rate_limit"\n}'))).toEqual({
      kind: "rate_limit",
      message: "Agent connection failed: Internal error: limit",
    });
    expect(turnErrorOf(err('{\n  "errorKind": "rate_limit"\n}'))).toEqual({ kind: "rate_limit", message: "" });
  });

  it("finds the trailing object past braces and quotes in the prose and in its strings", () => {
    const json = JSON.stringify({ detail: 'a { "}{" b \\', errorKind: "rate_limit", nested: { list: [{}] } });
    expect(turnErrorOf(err(`it's {not} "json" { : ${json} \n`))).toEqual({ kind: "rate_limit", message: `it's {not} "json" {` });
    expect(turnErrorOf(err(`${json} trailing }`))).toBeNull();
  });

  it.each([
    ["unfinished nested objects", '{"a":'.repeat(20_000) + "0}", null],
    ["a valid nested object", `boom: {"errorKind":"rate_limit","a":${'{"a":'.repeat(20_000)}0${"}".repeat(20_001)}`, { kind: "rate_limit", message: "boom" }],
    ["a run of spaces", `${" ".repeat(100_000)}x {"errorKind":"rate_limit"}`, { kind: "rate_limit", message: `${" ".repeat(100_000)}x` }],
  ])("reads a 100 KB message with %s in under a second", (_name, message, expected) => {
    const started = performance.now();
    const turnError = turnErrorOf(err(message));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(turnError).toEqual(expected);
  });

  it("reads only the top-level errorKind", () => {
    expect(turnErrorOf(err("x", { cause: { errorKind: "rate_limit" } }))).toBeNull();
    expect(turnErrorOf(err('x {"cause":{"errorKind":"rate_limit"}}'))).toBeNull();
    // With data, the message is not read.
    expect(turnErrorOf(err('x {"errorKind":"rate_limit"}', { details: "d" }))).toBeNull();
    expect(turnErrorOf(err("Internal error"))).toBeNull();
    expect(turnErrorOf({ code: -32602 })).toBeNull();
  });

  it("names a missing login by code and text, ahead of a limit", () => {
    expect(turnErrorOf(err("Authentication required", undefined, -32000))).toEqual({ kind: "auth_required", message: "Authentication required" });
    expect(turnErrorOf(err("authentication required: run /login", { errorKind: "rate_limit" }, -32000))?.kind).toBe("auth_required");
    expect(turnErrorOf(err("Authentication required"))).toBeNull();
    expect(turnErrorOf(err("Please sign in", undefined, -32000))).toBeNull();
  });

  it("ignores errorKind values that name inherited object properties", () => {
    for (const errorKind of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const direct = err("boom", { errorKind });
      const flat = err(`boom: {"errorKind":"${errorKind}"}`);
      for (const error of [direct, flat]) {
        expect(turnErrorOf(error), errorKind).toBeNull();
        expect(createTurnError()({ sessionId: "s1", requestId: 1, error }), errorKind).toEqual([]);
      }
    }
  });

  it("emits an ephemeral frame for the prompt's session", () => {
    const out = createTurnError()({ sessionId: "s1", requestId: 1, error: err("You've hit your limit", { errorKind: "rate_limit" }) });
    expect(out).toHaveLength(1);
    expect(out[0].sessionId).toBe("s1");
    expect(out[0].update).toEqual({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
    expect(expectValid(out[0])).toMatchObject({ v: 4, ephemeral: true, turn_error: { kind: "rate_limit", message: "You've hit your limit" } });
    expect(createTurnError()({ sessionId: "s1", requestId: 1, error: err("Internal error") })).toEqual([]);
  });

  describe("the reset time", () => {
    const NOW = Date.parse("2026-11-16T10:00:00Z");
    const PROSE = "You've hit your 5-hour limit · resets 1pm (UTC)";
    const setup = () => {
      const window = new LoadWindow();
      const limits = new TurnLimits(window, () => NOW);
      const fail = createTurnError(limits);
      const report = createRateLimit(limits);
      // The id of the latest prompt: the one an error answers.
      let current = 0;
      return {
        prompt: (id: number) => window.onClientLine(JSON.stringify({ jsonrpc: "2.0", id: (current = id), method: "session/prompt", params: { sessionId: "s1" } })),
        report: (info: Record<string, unknown>) => {
          const value = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: { amount: 1 }, _meta: { "_claude/rateLimit": info } } } };
          report({ value, raw: Buffer.from(JSON.stringify(value)) });
        },
        fail: (message: string, errorKind = "rate_limit") => {
          const out = fail({ sessionId: "s1", requestId: current, error: err(message, { errorKind }) });
          expect(out).toHaveLength(1);
          return expectValid(out[0]);
        },
      };
    };

    it("rides on the same frame as the error, read from its prose", () => {
      const { fail } = setup();
      expect(fail(PROSE)).toMatchObject({ ephemeral: true, turn_error: { kind: "rate_limit", message: PROSE }, rate_limit: { status: "rejected", resets_at: "2026-11-16T13:00:00.000Z", window: "five_hour" } });
      expect(createTurnError(new TurnLimits(undefined, () => NOW))({ sessionId: "s1", requestId: 1, error: err(`${PROSE}: {"errorKind":"rate_limit"}`) })[0].aoe.rate_limit?.window).toBe("five_hour");
    });

    it("comes from the error's own quota report before its prose", () => {
      const reset = (rateLimit: unknown, message = PROSE) =>
        createTurnError(new TurnLimits(undefined, () => NOW))({ sessionId: "s1", requestId: 1, error: err(message, { errorKind: "rate_limit", rateLimit }) }).map((e) => (expectValid(e).rate_limit as { resets_at: string } | undefined)?.resets_at)[0];
      const resetsAt = NOW / 1000 + 7200;
      expect(reset({ status: "rejected", rateLimitType: "five_hour", resetsAt }, "You've hit your limit")).toBe("2026-11-16T12:00:00.000Z");
      expect(reset({ status: "rejected", resetsAt })).toBe("2026-11-16T12:00:00.000Z");
      // One that names no closed window leaves the prose to read.
      for (const report of [{ status: "allowed", resetsAt }, { status: "rejected" }, { status: "rejected", resetsAt: 1 }, { status: "rejected", resetsAt, overageStatus: "allowed" }, "x"]) {
        expect(reset(report), JSON.stringify(report)).toBe("2026-11-16T13:00:00.000Z");
      }
    });

    it("is left out for another kind, and for prose that names none", () => {
      const { fail } = setup();
      expect(fail(PROSE, "billing_error")).not.toHaveProperty("rate_limit");
      expect(fail(PROSE, "overloaded")).not.toHaveProperty("rate_limit");
      expect(fail("You've hit your limit")).not.toHaveProperty("rate_limit");
    });

    it("is left out when Claude reported a closed window in the same turn", () => {
      const { prompt, report, fail } = setup();
      prompt(1);
      report({ status: "rejected", rateLimitType: "seven_day", resetsAt: NOW / 1000 + 60 });
      expect(fail(PROSE)).not.toHaveProperty("rate_limit");
      // Core drops the windows at each prompt.
      prompt(2);
      expect(fail(PROSE)).toHaveProperty("rate_limit");
      report({ status: "rejected", rateLimitType: "seven_day", resetsAt: NOW / 1000 - 60 });
      expect(fail(PROSE)).toHaveProperty("rate_limit");
    });
  });
});

describe("the error of a replaced prompt", () => {
  it("keeps its turn_error and sends no quota window", () => {
    const window = new LoadWindow();
    const fail = createTurnError(new TurnLimits(window, () => Date.parse("2026-11-16T10:00:00Z")));
    const prompt = (id: number) => window.onClientLine(JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "s1", prompt: [] } }));
    const error = err("You've hit your 5-hour limit · resets 1pm (UTC)", { errorKind: "rate_limit" });
    const sent = (requestId: number) => expectValid(fail({ sessionId: "s1", requestId, error })[0]);
    prompt(1);
    prompt(2);
    expect(sent(1)).toMatchObject({ turn_error: { kind: "rate_limit" } });
    expect(sent(1)).not.toHaveProperty("rate_limit");
    expect(sent(2)).toHaveProperty("rate_limit");
  });
});
