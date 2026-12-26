import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Interpreter, Proxy } from "../../src/proxy-sdk/index";
import { start, tempDir } from "./harness";

type Aoe = { key: string; after_adapter_sequence?: number; lease?: { op: string }; parent_tool_call?: string };
const aoeOf = (f: Record<string, unknown>): Aoe | undefined =>
  (f as { params?: { update?: { _meta?: { aoe?: Aoe } } } }).params?.update?._meta?.aoe;

const update = (kind: string, meta?: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: kind, ...(meta ? { _meta: { aoe: meta } } : {}) } },
  });

describe("anchors", () => {
  it("anchors emissions and leases to the adapter count, counting every adapter update", async () => {
    const file = join(tempDir(), "out.ndjson");
    writeFileSync(
      file,
      [
        update("agent_message_chunk"), // 1
        '{"jsonrpc":"2.0","id":5,"result":{}}', // a response takes no number
        update("agent_message_chunk", { v: 1, key: "adapter-anchored", after_adapter_sequence: 1 }), // 2, stripped
        update("tool_call"), // 3
        "not json",
        update("agent_message_chunk", { v: 1, key: "plain" }), // 4
      ].join("\n") + "\n",
    );
    const ref: { proxy?: Proxy } = {};
    const interpreter: Interpreter = ({ value }) => {
      const kind = (value.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate;
      if (kind !== "tool_call") {
        return [];
      }
      ref.proxy?.leases.acquire({ sessionId: "s1", kind: "busy", ttlMs: 60000 });
      return [
        { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "T" }, aoe: { parent_tool_call: "p" } },
      ];
    };
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    ref.proxy = h.proxy;
    h.input.end();
    await h.done;

    const synthetic = h
      .lines()
      .flatMap((l) => (l.startsWith("{") ? [JSON.parse(l) as Record<string, unknown>] : []))
      .map(aoeOf)
      .filter((a) => a?.key && a.key.includes(":"));
    // Lease acquire and the emission at count 3, then the release at the final count 4.
    expect(synthetic.map((a) => [a?.lease?.op ?? "emission", a?.after_adapter_sequence])).toEqual([
      ["acquire", 3],
      ["emission", 3],
      ["release", 4],
    ]);
    const keys = synthetic.map((a) => a?.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(h.lines()).toHaveLength(6 + 3);
  });

  it("runs interpreters on counted session/update frames, responses and other methods only", async () => {
    const file = join(tempDir(), "out.ndjson");
    const params = { sessionId: "s1", update: { sessionUpdate: "tool_call" } };
    const counted = { jsonrpc: "2.0", method: "session/update", params };
    const response = { jsonrpc: "2.0", id: 5, result: {} };
    const other = { jsonrpc: "2.0", id: 6, method: "session/request_permission", params };
    const uncounted = [
      { ...counted, id: 7 }, // request-shaped
      { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } }, // no update
    ];
    writeFileSync(file, [...uncounted, counted, response, other].map((v) => JSON.stringify(v)).join("\n") + "\n");
    const seen: unknown[] = [];
    const spy: Interpreter = ({ value }) => {
      seen.push(value);
      return [];
    };
    const h = start(["emit", file, "0"], { interpreters: [spy] });
    h.input.end();
    await h.done;

    expect(seen).toEqual([counted, response, other]);
    expect(h.lines()).toHaveLength(5);
  });

  it("rejects an interpreter that supplies key or after_adapter_sequence", async () => {
    const file = join(tempDir(), "out.ndjson");
    writeFileSync(file, update("tool_call") + "\n");
    const bad: Interpreter = () => [{ sessionId: "s1", update: {}, aoe: { key: "mine" } as never }];
    const h = start(["emit", file, "0"], { interpreters: [bad] });
    h.input.end();
    await expect(h.done).rejects.toThrow(/key/);
  });

  it("strips a forged _meta.aoe from an adapter frame and leaves the other lines untouched", async () => {
    const file = join(tempDir(), "out.ndjson");
    const plain = update("agent_message_chunk");
    const tail = '{"jsonrpc":"2.0","id":5,"result":{}}\r\n';
    const forged = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "tool_call", _meta: { vendor: { x: 1 }, aoe: { v: 3, key: "forged", ephemeral: true } } },
      },
    });
    const forgedOnly = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "tool_call", _meta: { aoe: { v: 3, key: "forged2" } } } },
    });
    writeFileSync(file, `${plain}\n${forged}\r\n${forgedOnly}\n${tail}`);
    let seen: unknown;
    const interpreter: Interpreter = ({ value, raw }) => {
      if (aoeOf(value)?.key === "forged") {
        seen = raw.toString("utf8");
      }
      return [];
    };
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    h.input.end();
    await h.done;

    const out = h.output().toString("utf8").split("\n");
    expect(out[0]).toBe(plain);
    expect(out[1]).toBe(
      '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","_meta":{"vendor":{"x":1}}}}}\r',
    );
    expect(out[2]).toBe('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call"}}}');
    expect(out.slice(3).join("\n")).toBe(tail);
    expect(seen).toBe(forged);
  });

  it("counts a stripped adapter frame as an adapter frame", async () => {
    const file = join(tempDir(), "out.ndjson");
    writeFileSync(file, update("tool_call", { v: 1, key: "forged", after_adapter_sequence: 7 }) + "\n");
    const interpreter: Interpreter = () => [{ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "T" }, aoe: {} }];
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    h.input.end();
    await h.done;
    const frames = h.frames();
    expect(aoeOf(frames[0])).toBeUndefined();
    expect(aoeOf(frames[1])?.after_adapter_sequence).toBe(1);
  });

  it("counts only adapter updates that core counts: notifications that carry an update", async () => {
    const file = join(tempDir(), "out.ndjson");
    const forged = { v: 1, key: "forged", after_adapter_sequence: 7 };
    const withId = (id: number | string) => ({
      jsonrpc: "2.0",
      id,
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", _meta: { aoe: forged } } },
    });
    writeFileSync(
      file,
      [
        JSON.stringify(withId(1)), // a request in core: not counted, still stripped
        JSON.stringify(withId("a")), // string id: same
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } }), // no update
        JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: ["s1"] }), // positional, no update
        update("tool_call"), // the only counted frame
      ].join("\n") + "\n",
    );
    const interpreter: Interpreter = ({ value }) => {
      const kind = (value.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate;
      return kind === "tool_call"
        ? [{ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "T" }, aoe: {} }]
        : [];
    };
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    h.input.end();
    await h.done;
    const frames = h.frames();
    expect(frames).toHaveLength(6);
    expect(aoeOf(frames[0])).toBeUndefined();
    expect(aoeOf(frames[1])).toBeUndefined();
    expect(aoeOf(frames[5])?.after_adapter_sequence).toBe(1);
  });

  it("counts a frame on the bytes forwarded: an id rewritten from 1e400 to null is a notification", async () => {
    const file = join(tempDir(), "out.ndjson");
    // Written literally: JSON.parse reads 1e400 as Infinity, JSON.stringify writes it as null.
    writeFileSync(
      file,
      '{"jsonrpc":"2.0","id":1e400,"method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"},"_meta":{"aoe":{}}}}}\n',
    );
    const interpreter: Interpreter = () => [{ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "T" }, aoe: {} }];
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    h.input.end();
    await h.done;
    const frames = h.frames();
    expect(frames[0]).toMatchObject({ id: null });
    expect(aoeOf(frames[1])?.after_adapter_sequence).toBe(1);
  });

  it("strips a forged _meta.aoe from an unterminated last line", async () => {
    const file = join(tempDir(), "out.ndjson");
    writeFileSync(file, update("tool_call", { v: 3, key: "forged" }));
    const h = start(["emit", file, "0"]);
    h.input.end();
    await h.done;
    const out = h.output().toString("utf8");
    expect(out).toContain("tool_call");
    expect(out).not.toContain("aoe");
  });

  it("strips a forged _meta.aoe from batch elements but does not count them", async () => {
    const file = join(tempDir(), "out.ndjson");
    const item = (meta: object) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "tool_call", _meta: meta } },
    });
    const bare = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call" } } };
    const other = { jsonrpc: "2.0", method: "other/notify", params: { update: { _meta: { aoe: { key: "kept" } } } } };
    const one = [item({ aoe: { v: 3, key: "f1" } })];
    const two = [item({ vendor: { x: 1 }, aoe: { v: 3, key: "f2" } }), other, item({ aoe: { v: 3, key: "f3" } })];
    writeFileSync(file, [JSON.stringify(one), JSON.stringify(two), update("tool_call")].join("\n") + "\n");
    const interpreter: Interpreter = () => [{ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "T" }, aoe: {} }];
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    h.input.end();
    await h.done;

    const out = h.lines();
    expect(out[0]).toBe(JSON.stringify([bare]));
    expect(out[1]).toBe(JSON.stringify([item({ vendor: { x: 1 } }), other, bare]));
    // Core's runner drops array lines uncounted: only the plain update counts.
    expect(aoeOf(JSON.parse(out[3]))?.after_adapter_sequence).toBe(1);
  });

  it("strips a forged _meta.aoe from positional session/update params and counts the single line", async () => {
    const file = join(tempDir(), "out.ndjson");
    const positional = (meta: object) => ({
      jsonrpc: "2.0",
      method: "session/update",
      params: ["s1", { sessionUpdate: "agent_message_chunk", _meta: meta }],
    });
    const forged = { aoe: { v: 3, key: "forged", after_adapter_sequence: 9 } };
    const bare = positional({});
    delete (bare.params[1] as { _meta?: object })._meta;
    writeFileSync(
      file,
      [JSON.stringify([positional({ vendor: { x: 1 }, ...forged })]), JSON.stringify(positional(forged))].join("\n") + "\n",
    );
    const interpreter: Interpreter = () => [{ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "T" }, aoe: {} }];
    const h = start(["emit", file, "0"], { interpreters: [interpreter] });
    h.input.end();
    await h.done;

    const out = h.lines();
    expect(out[0]).toBe(JSON.stringify([positional({ vendor: { x: 1 } })]));
    expect(out[1]).toBe(JSON.stringify(bare));
    expect(h.output().toString("utf8")).not.toContain("forged");
    // The interpreter runs for the single line only; the batch line is not counted.
    expect(aoeOf(JSON.parse(out[2]))?.after_adapter_sequence).toBe(1);
  });
});
