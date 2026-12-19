// The shipped claude-proxy registers no interpreter on Agent or subagent frames: they must
// reach the host byte for byte (so nothing, including `_meta.aoe`, is added), and core's own
// Claude parsing yields the same events as without the proxy. Runs the built entrypoint, so run `npm run build`
// before `npm test` locally (CI does); the `echo` adapter mode pipes stdin to stdout, so no initialize hello is involved.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const PROXY = fileURLToPath(new URL("../../.aoe-build/dist/proxy.js", import.meta.url));
const ACP_ADAPTER = fileURLToPath(new URL("./fixtures/adapter.mjs", import.meta.url));

beforeAll(() => {
  if (!existsSync(PROXY)) {
    throw new Error("missing .aoe-build/dist/proxy.js: run `npm run build` first");
  }
});

const frame = (sessionId: string, update: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

// Core acp-worker/test-shim/shim.mjs ASYNC_AGENT_ORPHAN (legacy async launch).
const LEGACY_ASYNC = [
  frame("s1", {
    sessionUpdate: "tool_call",
    toolCallId: "toolu_async_1",
    title: "Agent",
    kind: "think",
    status: "pending",
    rawInput: { description: "async test", prompt: "do the thing" },
  }),
  frame("s1", {
    sessionUpdate: "tool_call_update",
    toolCallId: "toolu_async_1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "Async agent launched successfully.\nagentId: async-test-1 (internal ID)" } }],
  }),
];

// Core update_events.rs fixture: metadata-only update carrying _meta.claudeCode.toolResponse.
const METADATA_ONLY = [
  frame("s1", {
    sessionUpdate: "tool_call_update",
    toolCallId: "toolu_meta_1",
    _meta: {
      claudeCode: {
        toolName: "Agent",
        toolResponse: {
          agentId: "a6654829ea0a19032",
          description: "grep tmux mentions repo-wide",
          prompt: "Grep the repo for tmux.",
          outputFile: "/tmp/x/tasks/a6654829ea0a19032.output",
          status: "async_launched",
        },
      },
    },
  }),
];

// ACP subagents RFD shapes from core src/acp/acp_client/connection/subagents.rs tests: subagent_update, a frame addressed
// to the child session, and an Agent tool_call with rawInput.run_in_background.
const RFD = [
  frame("s1", {
    sessionUpdate: "tool_call",
    toolCallId: "toolu_rfd_1",
    title: "Agent",
    kind: "think",
    status: "pending",
    rawInput: { description: "bg", prompt: "work", run_in_background: true },
  }),
  frame("s1", { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Explore", state: { state: "running" } }),
  frame("child-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } }),
  frame("s1", { sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "idle", stopReason: "end_turn" } }),
];

async function relay(raw: string): Promise<string> {
  // argv contract: `claude-proxy <adapter command> [args...]`. The adapter command is node itself, running the fixture in `echo` mode.
  const child = spawn(process.execPath, [PROXY, process.execPath, ACP_ADAPTER, "echo"], { stdio: ["pipe", "pipe", "inherit"] });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stdin.end(raw);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  expect(code).toBe(0);
  return Buffer.concat(chunks).toString("utf8");
}

const cases: [string, string[]][] = [
  ["legacy async launch", LEGACY_ASYNC],
  ["metadata-only claudeCode update", METADATA_ONLY],
  ["RFD subagent frames", RFD],
];

describe("subagent frames pass through untouched", () => {
  for (const [name, lines] of cases) {
    for (const eol of ["\n", "\r\n"]) {
      it(`${name} with ${JSON.stringify(eol)}`, async () => {
        const raw = lines.map((l) => l + eol).join("");
        expect(await relay(raw)).toBe(raw);
      });
    }
  }

  it("keeps order across a mixed stream", async () => {
    const mixed = [LEGACY_ASYNC[0], RFD[0], RFD[1], METADATA_ONLY[0], RFD[2], LEGACY_ASYNC[1], RFD[3]];
    const raw = mixed.map((l, i) => l + (i % 2 === 0 ? "\n" : "\r\n")).join("");
    expect(await relay(raw)).toBe(raw);
  });
});
