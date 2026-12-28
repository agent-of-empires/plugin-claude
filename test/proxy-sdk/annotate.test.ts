import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Interpreter, Proxy } from "../../src/proxy-sdk/index";
import { start, tempDir } from "./harness";

type Aoe = Record<string, unknown> & { key: string; after_adapter_sequence?: number; lease?: { op: string } };
const aoeOf = (line: string): Aoe | undefined => (JSON.parse(line) as { params?: { update?: { _meta?: { aoe?: Aoe } } } }).params?.update?._meta?.aoe;

const toolCall = (meta?: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "T", ...(meta ? { _meta: meta } : {}) } },
  });

const emission = (toolCallId: string) => ({ sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId }, aoe: {} });

function run(lines: string[], interpreters: Interpreter[]) {
  const file = join(tempDir(), "out.ndjson");
  writeFileSync(file, lines.map((l) => `${l}\n`).join(""));
  const h = start(["emit", file, "0"], { interpreters });
  h.input.end();
  return h;
}

describe("annotations", () => {
  it("lands on the source frame, keeping the adapter's _meta, with no anchor and no second frame", async () => {
    const source = toolCall({ claudeCode: { toolName: "Task" }, aoe: { key: "forged", ephemeral: true } });
    const h = run([source], [() => [{ annotate: { parent_tool_call: "p" } }]]);
    await h.done;

    expect(h.lines()).toHaveLength(1);
    const update = (h.frames()[0] as { params: { update: Record<string, unknown> } }).params.update;
    expect(update).toMatchObject({ sessionUpdate: "tool_call", toolCallId: "t1", title: "T" });
    expect(update._meta).toEqual({ claudeCode: { toolName: "Task" }, aoe: { parent_tool_call: "p", v: 4, key: expect.any(String) } });
  });

  it("annotates positional params", async () => {
    const source = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: ["s1", { sessionUpdate: "tool_call" }] });
    const h = run([source], [() => [{ annotate: { parent_tool_call: "p" } }]]);
    await h.done;

    expect(h.frames()[0]).toMatchObject({ params: ["s1", { _meta: { aoe: { parent_tool_call: "p" } } }] });
  });

  it("queues emit, lease and returned emissions after the source line, with its anchor", async () => {
    const ref: { proxy?: Proxy } = {};
    const interpreter: Interpreter = () => {
      ref.proxy?.emit(emission("emitted"));
      ref.proxy?.leases.acquire({ sessionId: "s1", kind: "busy", ttlMs: 60000 });
      return [emission("returned"), { annotate: { parent_tool_call: "p" } }];
    };
    const h = run([toolCall()], [interpreter]);
    ref.proxy = h.proxy;
    await h.done;

    const out = h.lines();
    const metas = out.map((l) => aoeOf(l));
    expect(metas[0]).toMatchObject({ parent_tool_call: "p" });
    expect(metas[0]?.after_adapter_sequence).toBeUndefined();
    expect(out[1]).toContain('"emitted"');
    expect(metas[2]?.lease?.op).toBe("acquire");
    expect(out[3]).toContain('"returned"');
    expect(metas.slice(1, 4).map((a) => a?.after_adapter_sequence)).toEqual([1, 1, 1]);
    expect(new Set(metas.map((a) => a?.key)).size).toBe(metas.length);
  });

  it("sends each emission as it was when emitted, after the source line", async () => {
    const ref: { proxy?: Proxy } = {};
    const interpreter: Interpreter = () => {
      const e = emission("first");
      ref.proxy?.emit(e);
      e.update.toolCallId = "second";
      ref.proxy?.emit(e);
      e.sessionId = "";
      return [];
    };
    const h = run([toolCall()], [interpreter]);
    ref.proxy = h.proxy;
    await h.done;

    const ids = h.frames().map((f) => (f as { params: { update: { toolCallId: string } } }).params.update.toolCallId);
    expect(ids).toEqual(["t1", "first", "second"]);
  });

  it("merges the annotations of two interpreters, and an empty one leaves the line untouched", async () => {
    const h = run(
      [toolCall()],
      [() => [{ annotate: { parent_tool_call: "p" } }], () => [{ annotate: { plan_proposal: { markdown: "m" } } }]],
    );
    await h.done;
    expect(h.lines()).toHaveLength(1);
    expect(aoeOf(h.lines()[0])).toMatchObject({ parent_tool_call: "p", plan_proposal: { markdown: "m" } });

    const spaced = '{"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s1", "update": {}}}';
    const plain = run([spaced], [() => [{ annotate: {} }]]);
    await plain.done;
    expect(plain.lines()).toEqual([spaced]);
  });

  const response = '{"jsonrpc":"2.0","id":5,"result":{}}';
  const request = JSON.stringify({ jsonrpc: "2.0", id: 6, method: "session/request_permission", params: { update: {} } });
  const annotate: Interpreter = () => [{ annotate: { parent_tool_call: "p" } }];
  const failures: Array<[string, string, Interpreter[], RegExp]> = [
    ["a duplicate primitive", toolCall(), [annotate, annotate], /parent_tool_call twice/],
    ["an invalid merged result", toolCall(), [() => [{ annotate: { ephemeral: true } }], () => [{ annotate: { monitor: {} } }]], /ephemeral/],
    ["a reserved field", toolCall(), [() => [{ annotate: { key: "mine" } as never }]], /must not set key/],
    ["a response as target", response, [annotate], /can be annotated/],
    ["another method as target", request, [annotate], /can be annotated/],
    [
      "a throw after an emission",
      toolCall(),
      [() => [emission("lost")], () => { throw new Error("boom"); }],
      /boom/,
    ],
    ["a bad emission", toolCall(), [() => [{ ...emission("bad"), sessionId: "" }]], /sessionId/],
  ];

  it.each(failures)("fails the run on %s without forwarding the line", async (_name, line, interpreters, error) => {
    const h = run([line], interpreters);
    await expect(h.done).rejects.toThrow(error);
    expect(h.output().toString("utf8")).toBe("");
  });
});
