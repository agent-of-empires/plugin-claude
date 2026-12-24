import { describe, expect, it } from "vitest";
import { buildFrame, injectHello, validateEmission } from "../../src/proxy-sdk/envelope";
import type { Emission } from "../../src/proxy-sdk/index";
import { envelope, hello } from "./schema";

const body = { sessionUpdate: "tool_call", toolCallId: "c1", title: "T" };
const emissions: Emission[] = [
  { sessionId: "s", update: body, aoe: { parent_tool_call: "p1" } },
  { sessionId: "s", update: body, aoe: { ephemeral: true } },
  { sessionId: "s", update: body, aoe: { memory_recall: { mode: "select", paths: ["a"], synthesized_text: null } } },
  { sessionId: "s", update: body, aoe: { plan_proposal: { markdown: "- a\n- b" } } },
  { sessionId: "s", update: body, aoe: { tool_presentation: { icon: "i", label: "l", primary: null, chips: ["c"] } } },
  { sessionId: "s", update: body, aoe: { option_preview: { option_id: "o", markdown: "m" } } },
  { sessionId: "s", update: body, aoe: { lease: { id: "l", kind: "busy", op: "acquire", ttl_ms: 5000 } } },
  { sessionId: "s", update: body, aoe: { lease: { id: "l", kind: "task", op: "renew", ttl_ms: 1 } } },
  { sessionId: "s", update: body, aoe: { lease: { id: "l", kind: "compaction", op: "release" } } },
  { sessionId: "s", update: body, aoe: { background_task: { id: "b", state: "started", ttl_ms: 5000 } } },
  { sessionId: "s", update: body, aoe: { background_task: { id: "b", state: "ended", status: "failed", exit_code: 2 } } },
  { sessionId: "s", update: body, aoe: { workflow_run: { id: "w", state: "started", ttl_ms: 5000, progress: { label: "l", completed: 1, total: 2 } } } },
  { sessionId: "s", update: body, aoe: { wakeup: { at: "2026-12-17T10:00:00Z", reason: null } } },
  { sessionId: "s", update: body, aoe: { monitor: { description: "d" } } },
  { sessionId: "s", update: body, aoe: { rate_limit: { status: "rejected", resets_at: "2026-12-17T15:00:00Z", window: "five_hour", overage: "rejected" } } },
  { sessionId: "s", update: body, aoe: { ephemeral: true, rate_limit: { status: "allowed" } } },
  { sessionId: "s", update: body, aoe: { ephemeral: true, turn_error: { kind: "auth_required", message: "Please run /login" } } },
  { sessionId: "s", update: body, aoe: { turn_error: { kind: "other", message: null } } },
];

function aoeOf(frame: Buffer): Record<string, unknown> {
  return JSON.parse(frame.toString("utf8")).params.update._meta.aoe;
}

describe("schema conformance", () => {
  it("validates every emitted envelope, and every lease carries op", () => {
    emissions.forEach((e, i) => {
      const aoe = aoeOf(buildFrame(e, `k:${i}`, 3));
      expect(envelope(aoe), JSON.stringify(envelope.errors)).toBe(true);
      expect(aoe).toMatchObject({ v: 4, key: `k:${i}`, after_adapter_sequence: 3 });
      const lease = aoe.lease as { op?: string } | undefined;
      if (lease) {
        // The schema leaves `op` optional but the contract requires it.
        expect(["acquire", "renew", "release"]).toContain(lease.op);
      }
    });
  });

  it("emits frames as a single complete line", () => {
    const frame = buildFrame(emissions[0], "k:1", 0).toString("utf8");
    expect(frame.endsWith("\n")).toBe(true);
    expect(frame.slice(0, -1)).not.toContain("\n");
  });

  it("validates the injected hello", () => {
    const line = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}\n');
    const out = JSON.parse(injectHello(line, "my-plugin").toString("utf8"));
    expect(hello(out.result._meta.aoe.proxy), JSON.stringify(hello.errors)).toBe(true);
    const claims = (handles: string[]) => hello({ plugin_id: "p", protocol_version: 2, primitive_schema_version: 4, handles });
    expect(claims(["background_task", "monitor", "rate_limit", "turn_error", "ephemeral"]), JSON.stringify(hello.errors)).toBe(true);
    expect(claims(["monitor"])).toBe(false);
    expect(hello({ plugin_id: "p", protocol_version: 2, primitive_schema_version: 4 })).toBe(false);
    expect(hello({ plugin_id: " ", protocol_version: 2, primitive_schema_version: 4, handles: [] })).toBe(false);
  });

  it("rejects what the contract forbids", () => {
    const bad = (aoe: object) => () => validateEmission({ sessionId: "s", update: body, aoe } as Emission);
    expect(bad({ key: "mine" })).toThrow(/key/);
    expect(bad({ after_adapter_sequence: 1 })).toThrow(/after_adapter_sequence/);
    expect(bad({ lease: { id: "l", kind: "busy", ttl_ms: 5 } })).toThrow(/op/);
    expect(bad({ lease: { id: "l", kind: "busy", op: "acquire" } })).toThrow(/ttl/);
    expect(bad({ lease: { id: "l", kind: "busy", op: "renew", ttl_ms: 3_600_001 } })).toThrow(/ttl/);
    expect(bad({ lease: { id: "l", kind: "busy", op: "release", ttl_ms: 5 } })).toThrow(/ttl/);
    expect(bad({ lease: { id: "", kind: "busy", op: "release" } })).toThrow(/id/);
    expect(bad({ ephemeral: true, background_task: { id: "b", state: "started" } })).toThrow(/ephemeral/);
    expect(bad({ ephemeral: true, workflow_run: { id: "w", state: "started" } })).toThrow(/ephemeral/);
    expect(bad({ ephemeral: true, wakeup: { at: "2026-12-17T10:00:00Z" } })).toThrow(/ephemeral/);
    expect(bad({ ephemeral: true, monitor: {} })).toThrow(/ephemeral/);
    expect(bad({ background_task: { id: "b", state: "ended", ttl_ms: 5 } })).toThrow(/ttl_ms/);
    expect(bad({ background_task: { id: " ", state: "ended" } })).toThrow(/blank/);
    expect(bad({ workflow_run: { id: " ", state: "started", ttl_ms: 5 } })).toThrow(/blank/);
    expect(bad({ background_task: { id: "b", state: "started" } })).toThrow(/ttl/);
    expect(bad({ workflow_run: { id: "w", state: "started" } })).toThrow(/ttl/);
    expect(bad({ workflow_run: { id: "w", state: "started", ttl_ms: 3_600_001 } })).toThrow(/ttl/);
    expect(bad({ background_task: { id: "b", state: "bogus", ttl_ms: 5 } })).toThrow(/state must be/);
    expect(bad({ workflow_run: { id: "w", state: "end", ttl_ms: 5 } })).toThrow(/state must be/);
    expect(bad({ background_task: { id: "b", ttl_ms: 5 } })).toThrow(/state must be/);
    expect(() => validateEmission({ sessionId: "", update: body, aoe: {} })).toThrow(/sessionId/);
    expect(bad({ rate_limit: { status: "blocked" } })).toThrow(/rate_limit: invalid status/);
    expect(bad({ rate_limit: { status: "rejected", resets_at: "2026-12-17" } })).toThrow(/resets_at/);
    expect(bad({ rate_limit: { status: "rejected", resets_at: 1766000000 } })).toThrow(/resets_at/);
    expect(bad({ rate_limit: { status: "rejected", window: "w".repeat(65) } })).toThrow(/window/);
    expect(bad({ rate_limit: { status: "rejected", overage: "allowed_warning" } })).toThrow(/overage/);
    expect(bad({ turn_error: { kind: "billing_error" } })).toThrow(/turn_error: invalid kind/);
    expect(bad({ turn_error: { kind: "other", message: 5 } })).toThrow(/message/);
  });

  it("accepts every wakeup.at form core accepts", () => {
    for (const at of [
      "2026-12-17T10:00:00Z",
      "2026-12-17T10:00:00z",
      "2026-12-17t10:00:00Z",
      "2026-12-17 10:00:00Z",
      "2026-12-17T10:00:00+02:00",
      "2026-12-17T10:00:00+0130",
      "2026-12-17T10:00:00-0500",
      "2026-12-17T10:00:00.1Z",
      "2026-12-17T10:00:00.123456789+00:00",
      "+2026-12-17T10:00:00Z",
      "-0001-01-01T00:00:00Z",
      "2026-12-17T10:00:00.1234567890Z",
      "2026-12-17_10:00:00Z",
      "2026-12-17X10:00:00Z",
      "+12-01-01T00:00:00Z",
    ]) {
      expect(() => validateEmission({ sessionId: "s", update: body, aoe: { wakeup: { at } } }), at).not.toThrow();
    }
  });

  it("rejects a wakeup.at that is not an RFC 3339 timestamp with an offset", () => {
    for (const wakeup of [
      { at: "2026-12-17T10:00:00" },
      { at: "2026-12-17" },
      { at: "tomorrow" },
      { at: "2026-12-17T10:00:00+000" },
      { at: 1766000000 },
      {},
    ]) {
      expect(() => validateEmission({ sessionId: "s", update: body, aoe: { wakeup } } as Emission)).toThrow(/wakeup: at must be an RFC 3339/);
    }
  });
});
