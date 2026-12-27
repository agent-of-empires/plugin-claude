/* global process */
// Fixture for the interpreter tests of claude-proxy, behind a launcher named like a container runtime.
//   <bin> adapter          an ACP adapter: answers each request, and before the answer to
//                          session/load (a replay) or session/prompt sends a Bash tool_call_update
//                          that launched the background task `bg-<toolCallId>`
//   <bin> exec <id> ...    what the proxy runs inside a container: logs its argv to FAKE_RUNTIME_LOG and fails
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [mode] = process.argv.slice(2);

if (mode === "exec") {
  appendFileSync(process.env.FAKE_RUNTIME_LOG, JSON.stringify(process.argv.slice(2)) + "\n");
  process.exit(1);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const launch = (sessionId, toolCallId) =>
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        _meta: { claudeCode: { toolName: "Bash", toolResponse: { stdout: "", backgroundTaskId: `bg-${toolCallId}` } } },
      },
    },
  });

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "session/load") {
    launch(msg.params.sessionId, "tc-replay");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-replay-recall",
          title: "memory_recall",
          kind: "read",
          status: "completed",
          locations: [{ path: "/memory/notes.md" }],
          _meta: { claudeCode: { toolName: "memory_recall", parentToolUseId: "tc-parent", toolResponse: { mode: "recall" } } },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-replay-write",
          _meta: { claudeCode: { toolName: "Write", toolResponse: { type: "create", filePath: "/notes.md", content: "saved" } } },
        },
      },
    });
  } else if (msg.method === "session/prompt") {
    launch(msg.params.sessionId, "tc-live");
  }
  if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: msg.method === "initialize" ? { protocolVersion: 1 } : {} });
  }
});
