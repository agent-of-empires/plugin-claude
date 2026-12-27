/* global process, setTimeout */
// Scripted claude-agent-acp for test/e2e/subagent.test.ts: one prompt delegates to a child
// session that reads a file, then holds until SUBAGENT_RELEASE_FILE exists before replying.
import { execFileSync } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const { SUBAGENT_RECORD_FILE: recordFile, SUBAGENT_RELEASE_FILE: releaseFile } = process.env;
let clientCapabilities;
let delegated = false;

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const text = (value) => [{ type: "text", text: value }];

async function delegate() {
  // Recorded at prompt time: a failed proxied launch is relaunched without the proxy.
  const parent = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(process.ppid)], { encoding: "utf8" }).trim();
  writeFileSync(`${recordFile}.tmp`, JSON.stringify({ parent, clientCapabilities }));
  renameSync(`${recordFile}.tmp`, recordFile);

  update("root", { sessionUpdate: "subagent_update", sessionId: "child-1", title: "Explore", state: { state: "running" } });
  update("root", {
    sessionUpdate: "session_message",
    messageId: "toolu_agent_1",
    senderSessionId: "root",
    recipientSessionId: "child-1",
    recipientMessageId: "toolu_agent_1",
    content: text("Read the target file"),
  });
  update("child-1", {
    sessionUpdate: "tool_call",
    toolCallId: "child-read-1",
    title: "Read",
    kind: "read",
    status: "pending",
    rawInput: { file_path: "subagent-target.txt" },
  });
  update("child-1", { sessionUpdate: "tool_call_update", toolCallId: "child-read-1", status: "completed" });

  while (!existsSync(releaseFile)) await new Promise((resolve) => setTimeout(resolve, 100));

  update("root", {
    sessionUpdate: "session_message",
    messageId: "toolu_agent_1:reply",
    senderSessionId: "child-1",
    recipientSessionId: "root",
    content: text("The target file was read."),
  });
  update("root", { sessionUpdate: "subagent_update", sessionId: "child-1", state: { state: "idle", stopReason: "end_turn" } });
}

async function answer({ id, method, params }) {
  if (method === "initialize") {
    clientCapabilities = params.clientCapabilities;
    const agentInfo = { name: "@agentclientprotocol/claude-agent-acp", version: "0.103.0" };
    return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo, authMethods: [] } });
  }
  if (method === "session/new") return send({ id, result: { sessionId: "root" } });
  if (method === "session/prompt") {
    if (!delegated) {
      delegated = true;
      await delegate();
    }
    return send({ id, result: { stopReason: "end_turn" } });
  }
  send({ id, result: {} });
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method && message.id !== undefined) void answer(message);
  })
  .on("close", () => process.exit(0));
