/* global process, performance, setTimeout */
// Fixture adapter for scripts/bench-proxy.mjs. Waits for one line on stdin, then writes
// <count> session/update lines, each carrying its send time (epoch ms) in `params.ts`.
import { createInterface } from "node:readline";

const count = Number(process.argv[2] ?? 5000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rl = createInterface({ input: process.stdin });
rl.once("line", async () => {
  for (let i = 0; i < count; i++) {
    const ts = performance.timeOrigin + performance.now();
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s1", ts, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } },
      }) + "\n",
    );
    if (i % 10 === 9) {
      await sleep(1);
    }
  }
  process.stdout.end();
  rl.close();
});
