/* global process, setTimeout */
// Fixture adapter for scripts/bench-proxy.mjs. Waits for one line on stdin, then writes
// <count> session/update lines, each carrying its send time in `params.ts` as a
// process.hrtime.bigint() nanosecond string (a system-wide monotonic clock).
import { createInterface } from "node:readline";

const count = Number(process.argv[2] ?? 5000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rl = createInterface({ input: process.stdin });
rl.once("line", async () => {
  for (let i = 0; i < count; i++) {
    const ts = process.hrtime.bigint().toString();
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
