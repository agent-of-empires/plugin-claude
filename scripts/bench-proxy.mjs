// Added latency and peak RSS of claude-proxy: relays N timestamped session/update lines
// from a fixture adapter through the launcher and through a direct pipe, then reports the
// per-percentile difference. Report only: it never fails on a threshold.
// Usage: node scripts/bench-proxy.mjs   (after `npm run build`)

import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const COUNT = 5000;
const root = process.cwd();
const adapter = resolve(root, "test/fixtures/bench-adapter.mjs");
const launcher = resolve(root, ".aoe-build/node/bin/claude-proxy");

if (!existsSync(resolve(root, ".aoe-build/dist/proxy.js"))) {
  throw new Error("missing .aoe-build/dist/proxy.js: run `npm run build` first");
}
execFileSync(process.execPath, ["scripts/write-aoe-wrapper.mjs"], { cwd: root, stdio: "ignore" });

const now = () => performance.timeOrigin + performance.now();

const rssKb = (pid) =>
  new Promise((done) => {
    execFile("ps", ["-o", "rss=", "-p", String(pid)], (err, out) => done(err ? 0 : Number(out.trim()) || 0));
  });

// Resolves with the per-update latencies (ms) and the peak RSS (KB) of the spawned process.
function measure(command, args) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
    const latencies = [];
    let peak = 0;
    let rest = "";
    const poll = setInterval(async () => {
      peak = Math.max(peak, await rssKb(child.pid));
    }, 20);
    child.on("error", fail);
    child.stdout.on("data", (chunk) => {
      const received = now();
      const lines = (rest + chunk.toString("utf8")).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        latencies.push(received - JSON.parse(line).params.ts);
      }
    });
    child.on("close", () => {
      clearInterval(poll);
      done({ latencies, peak });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "bench/start" }) + "\n");
    child.stdin.end();
  });
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const sortAsc = (values) => [...values].sort((a, b) => a - b);

const direct = await measure(process.execPath, [adapter, String(COUNT)]);
const proxied = await measure(launcher, [process.execPath, adapter, String(COUNT)]);
for (const [name, run] of [["direct", direct], ["proxied", proxied]]) {
  if (run.latencies.length !== COUNT) {
    throw new Error(`${name} run delivered ${run.latencies.length} of ${COUNT} updates`);
  }
}

const d = sortAsc(direct.latencies);
const p = sortAsc(proxied.latencies);
const added = [50, 95, 99].map((q) => percentile(p, q) - percentile(d, q));

const report = [
  `### claude-proxy bench (${COUNT} updates, ${process.platform}/${process.arch}, node ${process.version})`,
  "",
  "| metric | direct | proxied | added |",
  "| --- | --- | --- | --- |",
  ...[50, 95, 99].map((q, i) => `| p${q} latency (ms) | ${percentile(d, q).toFixed(3)} | ${percentile(p, q).toFixed(3)} | ${added[i].toFixed(3)} |`),
  `| peak RSS of the proxy (KB) | n/a | ${proxied.peak} | n/a |`,
  "",
  `Added p95 ${added[1] < 2 ? "is" : "is NOT"} under 2 ms.`,
  "",
].join("\n");

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
