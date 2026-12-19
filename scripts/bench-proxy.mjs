/* global process, console, setTimeout, clearTimeout */
// Added latency and peak RSS of claude-proxy: relays N timestamped session/update lines
// from a fixture adapter through the launcher and through a direct pipe (alternating
// rounds, pooled per arm), then reports the per-percentile difference. RSS comes from a
// separate proxied run. Report only: it never fails on a threshold.
// Usage: node scripts/bench-proxy.mjs   (after `npm run build`)

import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const COUNT = 5000;
const root = process.cwd();
const adapter = resolve(root, "test/fixtures/bench-adapter.mjs");
const launcher = resolve(root, ".aoe-build/node/bin/claude-proxy");

if (!existsSync(resolve(root, ".aoe-build/dist/proxy.js"))) {
  throw new Error("missing .aoe-build/dist/proxy.js: run `npm run build` first");
}
execFileSync(process.execPath, ["scripts/write-aoe-wrapper.mjs"], { cwd: root, stdio: "ignore" });

const ROUNDS = 3;
const WARMUP = 200;
const TIMEOUT_MS = 60_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const rssKb = (pid) =>
  new Promise((done) => {
    execFile("ps", ["-o", "rss=", "-p", String(pid)], (err, out) => done(err ? 0 : Number(out.trim()) || 0));
  });

// Resolves with the per-update latencies (ms) and, when `pollRss` is set, the peak RSS (KB)
// of the spawned process. Send stamps (adapter) and receive stamps (here) are both
// process.hrtime.bigint() nanoseconds, which share one system-wide monotonic clock.
// RSS is only polled in a dedicated run so `ps` never competes with the latency runs.
function measure(command, args, { pollRss = false } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
    const latencies = [];
    let peak = 0;
    let rest = "";
    let timedOut = false;
    let running = true;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    if (pollRss) {
      (async () => {
        while (running) {
          peak = Math.max(peak, await rssKb(child.pid));
          await sleep(20);
        }
      })();
    }
    child.on("error", (err) => {
      running = false;
      clearTimeout(timer);
      fail(err);
    });
    child.stdout.on("data", (chunk) => {
      const received = process.hrtime.bigint();
      const lines = (rest + chunk.toString("utf8")).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        latencies.push(Number(received - BigInt(JSON.parse(line).params.ts)) / 1e6);
      }
    });
    child.on("close", (code, signal) => {
      running = false;
      clearTimeout(timer);
      if (timedOut) {
        fail(new Error(`${command} timed out after ${TIMEOUT_MS / 1000} s`));
      } else if (code !== 0) {
        fail(new Error(`${command} exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
      } else {
        done({ latencies, peak });
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "bench/start" }) + "\n");
    child.stdin.end();
  });
}

async function latencyRun(name, command, args) {
  const run = await measure(command, args);
  if (run.latencies.length !== COUNT) {
    throw new Error(`${name} run delivered ${run.latencies.length} of ${COUNT} updates`);
  }
  return run.latencies.slice(WARMUP);
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const sortAsc = (values) => [...values].sort((a, b) => a - b);

const proxiedArgs = [process.execPath, adapter, String(COUNT)];
const directLatencies = [];
const proxiedLatencies = [];
for (let round = 0; round < ROUNDS; round++) {
  directLatencies.push(...(await latencyRun("direct", process.execPath, [adapter, String(COUNT)])));
  proxiedLatencies.push(...(await latencyRun("proxied", launcher, proxiedArgs)));
}

const rssRun = await measure(launcher, proxiedArgs, { pollRss: true });
if (rssRun.peak === 0) {
  throw new Error("peak RSS of the proxy measured as 0: ps found no process");
}

const d = sortAsc(directLatencies);
const p = sortAsc(proxiedLatencies);
const added = [50, 95, 99].map((q) => percentile(p, q) - percentile(d, q));

const report = [
  `### claude-proxy bench (${ROUNDS} rounds of ${COUNT} updates, first ${WARMUP} of each run dropped, ${process.platform}/${process.arch}, node ${process.version})`,
  "",
  "| metric | direct | proxied | added |",
  "| --- | --- | --- | --- |",
  ...[50, 95, 99].map((q, i) => `| p${q} latency (ms) | ${percentile(d, q).toFixed(3)} | ${percentile(p, q).toFixed(3)} | ${added[i].toFixed(3)} |`),
  `| peak RSS of the proxy (KB) | n/a | ${rssRun.peak} | n/a |`,
  "",
  added[1] < 2 ? `Added p95 is under 2 ms (${added[1].toFixed(3)} ms).` : `Added p95 is NOT under 2 ms (${added[1].toFixed(3)} ms).`,
  "",
].join("\n");

console.log(report);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
