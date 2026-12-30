// claude-proxy end to end: spawns the built entrypoint (run `npm run build` first).
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HANDLES } from "../src/interpreters";

// The test timeout must exceed run()'s 15000 ms deadline, or vitest fails a stalled test
// before the deadline can kill the child process group.
vi.setConfig({ testTimeout: 30_000 });

const PROXY = fileURLToPath(new URL("../.aoe-build/dist/proxy.js", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const LAUNCHER = join(ROOT, ".aoe-build/node/bin/claude-proxy");
const SHIM = fileURLToPath(new URL("./fixtures/shim.mjs", import.meta.url));
const PROBE = fileURLToPath(new URL("./fixtures/probe.mjs", import.meta.url));
const LIFECYCLE = fileURLToPath(new URL("./fixtures/lifecycle-adapter.mjs", import.meta.url));
const DISPOSE_SPY = fileURLToPath(new URL("./fixtures/dispose-spy.mjs", import.meta.url));
const ACP_ADAPTER = fileURLToPath(new URL("./proxy-sdk/fixtures/adapter.mjs", import.meta.url));

interface Result {
  code: number | null;
  stdout: Buffer;
}

interface RunOptions {
  env?: NodeJS.ProcessEnv;
  /** Child fd number to the parent fd that backs it. */
  fds?: Record<number, number>;
  /** Lines written to stdin; stdin ends once a response with this id arrives (or at once without one). */
  input?: string[];
  endOnId?: number;
  /** Deadline in ms before the child is killed and the run rejects (default 15000). */
  timeoutMs?: number;
  /** Keeps stdin open after the endOnId response until this returns true (up to 10 s), so work the adapter's shutdown would abort can finish. */
  endWhen?: () => boolean;
}

function run(command: string, args: string[], opts: RunOptions = {}): Promise<Result> {
  const stdio: Array<"pipe" | "inherit" | "ignore" | number> = ["pipe", "pipe", "inherit"];
  for (const [childFd, parentFd] of Object.entries(opts.fds ?? {})) {
    while (stdio.length < Number(childFd)) {
      stdio.push("ignore");
    }
    stdio[Number(childFd)] = parentFd;
  }
  // detached: own process group, so the kill below also reaches the node and adapter the launcher spawns.
  const child = spawn(command, args, { stdio, env: opts.env ?? process.env, detached: true });
  const killGroup = (): void => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // Group already gone, or never started: fall back to the child alone.
      child.kill("SIGKILL");
    }
  };
  const timeoutMs = opts.timeoutMs ?? 15000;
  const chunks: Buffer[] = [];
  let seen = "";
  let ended = false;
  let poll: NodeJS.Timeout | undefined;
  const endOnId = opts.endOnId;
  child.stdout!.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    if (endOnId === undefined) {
      return;
    }
    seen += chunk.toString("utf8");
    const lines = seen.split("\n");
    seen = lines.pop() ?? "";
    if (!ended && lines.some((l) => (JSON.parse(l) as { id?: number }).id === endOnId)) {
      ended = true;
      const deadline = Date.now() + 10_000;
      const closeWhenReady = () => {
        poll = undefined;
        if (!opts.endWhen || opts.endWhen() || Date.now() >= deadline) {
          child.stdin!.end();
        } else {
          poll = setTimeout(closeWhenReady, 25);
        }
      };
      closeWhenReady();
    }
  });
  for (const line of opts.input ?? []) {
    child.stdin!.write(line + "\n");
  }
  if (endOnId === undefined) {
    child.stdin!.end();
  }
  return new Promise<Result>((resolve, reject) => {
    const timer = setTimeout(() => {
      killGroup();
      reject(new Error(`${command} ${args.join(" ")} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(poll);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(poll);
      resolve({ code, stdout: Buffer.concat(chunks) });
    });
  }).finally(killGroup);
}

const lines = (buf: Buffer): string[] =>
  buf
    .toString("utf8")
    .split("\n")
    .filter((l) => l !== "");

let dir = "";

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** An executable named `name` that runs the lifecycle fixture, so it can stand in for the adapter wrapper and for the runtime's own `exec`. */
function fakeRuntime(name: string): string {
  const bin = join(dir, `bin-${name}`);
  mkdirSync(bin, { recursive: true });
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(LIFECYCLE)} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

const prompt = { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "go" }] } };

beforeAll(() => {
  if (!existsSync(PROXY)) {
    throw new Error("missing .aoe-build/dist/proxy.js: run `npm run build` first");
  }
  execFileSync(process.execPath, ["scripts/write-aoe-wrapper.mjs"], { cwd: ROOT, stdio: "ignore" });
  dir = mkdtempSync(join(tmpdir(), "claude-proxy-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } };

describe("claude-proxy", () => {
  it("adds the plugin hello to the initialize result", async () => {
    const out = await run(process.execPath, [PROXY, process.execPath, ACP_ADAPTER, "acp"], {
      env: { ...process.env, AOE_CLAUDE_INTERPRETERS: undefined },
      input: [JSON.stringify(initialize)],
    });
    const first = JSON.parse(lines(out.stdout)[0]);
    expect(first.result._meta.aoe.proxy).toEqual({
      plugin_id: "agent-of-empires.claude",
      protocol_version: 2,
      primitive_schema_version: 4,
      handles: [],
    });
  });

  it("claims the interpreters' primitives only while they run", async () => {
    const env = { ...process.env, AOE_CLAUDE_INTERPRETERS: "1", CLAUDE_CONFIG_DIR: mkdtempSync(join(dir, "store-")) };
    const out = await run(process.execPath, [PROXY, process.execPath, ACP_ADAPTER, "acp"], { env, input: [JSON.stringify(initialize)] });
    expect(JSON.parse(lines(out.stdout)[0]).result._meta.aoe.proxy.handles).toEqual([...HANDLES]);
  });

  it("adds the plan_proposal to an ExitPlanMode request without the interpreters", async () => {
    const file = join(dir, "exit-plan.ndjson");
    const params = { sessionId: "s1", toolCall: { toolCallId: "t", name: "ExitPlanMode", rawInput: { plan: "- step" } }, options: [] };
    writeFileSync(file, JSON.stringify({ jsonrpc: "2.0", id: 5, method: "session/request_permission", params }) + "\n");
    const out = await run(process.execPath, [PROXY, process.execPath, ACP_ADAPTER, "emit", file, "0"], {
      env: { ...process.env, AOE_CLAUDE_INTERPRETERS: undefined },
    });
    expect(out.code).toBe(0);
    expect(JSON.parse(lines(out.stdout)[0]).params._meta.aoe.plan_proposal).toEqual({ markdown: "- step" });
  });

  it("relays a real ACP agent with identical lines, apart from the hello", async () => {
    const input = [
      JSON.stringify(initialize),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId: "pre-seeded", prompt: [{ type: "text", text: "hello" }] },
      }),
    ];
    // A pre-seeded session skips session/new, whose id is random.
    const env = { ...process.env, SHIM_PRESEED_SESSION_ID: "pre-seeded" };
    const direct = await run(process.execPath, [SHIM], { env, input, endOnId: 2 });
    const proxied = await run(process.execPath, [PROXY, process.execPath, SHIM], { env, input, endOnId: 2 });

    const want = lines(direct.stdout);
    const got = lines(proxied.stdout);
    expect(want.length).toBeGreaterThan(2);
    expect(got).toHaveLength(want.length);

    const init = JSON.parse(got[0]);
    expect(init.result._meta.aoe.proxy.plugin_id).toBe("agent-of-empires.claude");
    delete init.result._meta.aoe.proxy;
    if (Object.keys(init.result._meta.aoe).length === 0) {
      delete init.result._meta.aoe;
    }
    if (Object.keys(init.result._meta).length === 0) {
      delete init.result._meta;
    }
    expect(JSON.stringify(init)).toBe(JSON.stringify(JSON.parse(want[0])));
    expect(got.slice(1)).toEqual(want.slice(1));
    expect(proxied.code).toBe(direct.code);
  });

  it("relays a line that arrives in many chunks", async () => {
    const line = JSON.stringify({ jsonrpc: "2.0", method: "x", params: { text: "a".repeat(1 << 20) } });
    const out = await run(process.execPath, [PROXY, process.execPath, ACP_ADAPTER, "echo"], { input: [line] });
    expect(lines(out.stdout)).toEqual([line]);
  });

  // The pending write must not keep the process alive past the kill grace.
  it("exits when the worker stops reading", async () => {
    const fifo = join(dir, "unread");
    execFileSync("mkfifo", [fifo]);
    // A reader that never reads. Non-blocking, so this open does not wait for the writer.
    const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      // The line is far larger than the fifo's buffer, so its write stays pending.
      const line = JSON.stringify({ jsonrpc: "2.0", method: "x", params: { text: "a".repeat(1 << 21) } });
      const argv = ["-c", 'exec "$0" "$@" >"$UNREAD"', LAUNCHER, process.execPath, ACP_ADAPTER, "echo"];
      const out = await run("sh", argv, { env: { ...process.env, UNREAD: fifo }, input: [line] });
      expect(out.code).toBe(1);
    } finally {
      closeSync(reader);
    }
  });

  it("passes fd 9 to the adapter at the same number when the argv names /dev/fd/9", async () => {
    const file = join(dir, "fd9.env");
    writeFileSync(file, "SANDBOX_VAR=1\n");
    const fd = openSync(file, "r");
    try {
      // The launcher (not `node proxy.js`) is the real entry, and `--` keeps the probe's own
      // node from reading the env file as a node option.
      const out = await run(LAUNCHER, [process.execPath, "--", PROBE, "--env-file", "/dev/fd/9"], {
        fds: { 9: fd },
      });
      expect(JSON.parse(lines(out.stdout)[0]).fd9).toBe("SANDBOX_VAR=1\n");
    } finally {
      closeSync(fd);
    }
  });

  // Compares dev:ino, not "fd 9 is closed": the adapter's own Node can hold an unrelated fd 9 on some platforms.
  it.each([
    ["no env-file arg", ["--flag"]],
    ["a bare /dev/fd/9 arg", ["/dev/fd/9"]],
  ])("does not pass fd 9 to the adapter without --env-file /dev/fd/9 (%s)", async (_name, extra) => {
    const file = join(dir, "fd9-negative.env");
    writeFileSync(file, "SANDBOX_VAR=1\n");
    const fd = openSync(file, "r");
    try {
      const { dev, ino } = fstatSync(fd);
      const out = await run(LAUNCHER, [process.execPath, "--", PROBE, ...extra], { fds: { 9: fd } });
      const { fd9Stat } = JSON.parse(lines(out.stdout)[0]) as { fd9Stat: { dev: number; ino: number } | null };
      expect(fd9Stat === null || fd9Stat.dev !== dev || fd9Stat.ino !== ino).toBe(true);
    } finally {
      closeSync(fd);
    }
  });

  it("strips AOE_PROXY_LAUNCH_CONFIG from the adapter env", async () => {
    const env = { ...process.env, AOE_PROXY_LAUNCH_CONFIG: "/tmp/launch.json" };
    const out = await run(LAUNCHER, [process.execPath, "--", PROBE, "--flag", "value"], { env });
    const probe = JSON.parse(lines(out.stdout)[0]);
    expect(probe.launchConfig).toBeNull();
    expect(probe.args).toEqual(["--flag", "value"]);
  });

  it("fails with a usage error without an adapter command", async () => {
    const out = await run(LAUNCHER, []);
    expect(out.code).toBe(2);
  });

  it("generates a launcher that execs node with -- before the proxy entrypoint", () => {
    expect(readFileSync(LAUNCHER, "utf8")).toMatch(/^#!\/bin\/sh\nexec '(?:[^']|'\\'')+' -- '(?:[^']|'\\'')+\/dist\/proxy\.js' "\$@"\n$/);
  });

  it("with the interpreters on, execs through the adapter command inside the container named by the launch config", async () => {
    const runtime = fakeRuntime("container");
    const log = join(dir, "runtime.log");
    const config = join(dir, "launch.json");
    writeFileSync(config, JSON.stringify({ version: 1, session_id: "s1", container_id: "c-123", store_root: "/aoe" }));
    const env = { ...process.env, AOE_CLAUDE_INTERPRETERS: "1", AOE_PROXY_LAUNCH_CONFIG: config, FAKE_RUNTIME_LOG: log };
    await run(process.execPath, [PROXY, runtime, "adapter"], { env, input: [JSON.stringify(prompt)], endOnId: 3, endWhen: () => existsSync(log) && readFileSync(log, "utf8").includes("\n") });
    const first = JSON.parse(readFileSync(log, "utf8").split("\n")[0]);
    expect(first.slice(0, 2)).toEqual(["exec", "c-123"]);
  });

  describe("interpreters", () => {
    const parse = (out: Result) => lines(out.stdout).map((l) => JSON.parse(l) as { params?: { sessionId?: string; update?: { toolCallId?: string; _meta?: { aoe?: { background_task?: { id: string; state: string } } } } } });
    const tasks = (out: Result) => parse(out).filter((f) => f.params?.update?._meta?.aoe?.background_task);
    /** An empty Claude store, so a launched task finds no transcript. */
    const envFor = (extra: NodeJS.ProcessEnv = {}) => ({ ...process.env, AOE_CLAUDE_INTERPRETERS: undefined, CLAUDE_CONFIG_DIR: mkdtempSync(join(dir, "store-")), ...extra });

    it("changes nothing without the flag", async () => {
      const runtime = fakeRuntime("docker");
      const direct = await run(runtime, ["adapter"], { env: envFor(), input: [JSON.stringify(prompt)], endOnId: 3 });
      const proxied = await run(process.execPath, [PROXY, runtime, "adapter"], { env: envFor(), input: [JSON.stringify(prompt)], endOnId: 3 });
      expect(tasks(proxied)).toEqual([]);
      expect(lines(proxied.stdout)).toEqual(lines(direct.stdout));
    });

    it("with the flag, a Bash background task adds a started frame and relays the rest unchanged", async () => {
      const runtime = fakeRuntime("docker");
      const direct = await run(runtime, ["adapter"], { env: envFor(), input: [JSON.stringify(prompt)], endOnId: 3 });
      const proxied = await run(process.execPath, [PROXY, runtime, "adapter"], { env: envFor({ AOE_CLAUDE_INTERPRETERS: "1" }), input: [JSON.stringify(prompt)], endOnId: 3 });
      const started = tasks(proxied).filter((f) => f.params?.update?._meta?.aoe?.background_task?.state === "started");
      expect(started).toHaveLength(1);
      expect(started[0].params).toMatchObject({ sessionId: "s1", update: { toolCallId: "tc-live", _meta: { aoe: { background_task: { id: "bg-tc-live" } } } } });
      const relayed = lines(proxied.stdout).filter((l) => !JSON.parse(l).params?.update?._meta?.aoe);
      expect(relayed).toEqual(lines(direct.stdout));
    });

    it("starts nothing for a session/load replay, and relays the stream unchanged", async () => {
      const runtime = fakeRuntime("docker");
      const load = { jsonrpc: "2.0", id: 2, method: "session/load", params: { sessionId: "s1", cwd: "/w", mcpServers: [] } };
      const input = [JSON.stringify(load), JSON.stringify(prompt)];
      const direct = await run(runtime, ["adapter"], { env: envFor(), input, endOnId: 3 });
      const proxied = await run(process.execPath, [PROXY, runtime, "adapter"], { env: envFor({ AOE_CLAUDE_INTERPRETERS: "1" }), input, endOnId: 3 });
      const started = tasks(proxied).filter((f) => f.params?.update?._meta?.aoe?.background_task?.state === "started");
      expect(started.map((f) => f.params?.update?.toolCallId)).toEqual(["tc-live"]);
      expect(lines(direct.stdout).some((l) => l.includes("tc-replay"))).toBe(true);
      expect(lines(proxied.stdout).filter((l) => !JSON.parse(l).params?.update?._meta?.aoe)).toEqual(lines(direct.stdout));
    });

    it("disposes the tracker when the adapter exits, with the flag only", async () => {
      const runtime = fakeRuntime("docker");
      const argv = ["--import", pathToFileURL(DISPOSE_SPY).href, PROXY, runtime, "adapter"];
      for (const [flag, want] of [["1", "disposed\n"], [undefined, ""]] as const) {
        const log = join(dir, `dispose-${flag ?? "off"}.log`);
        const out = await run(process.execPath, argv, { env: envFor({ AOE_CLAUDE_INTERPRETERS: flag, DISPOSE_LOG: log }), input: [JSON.stringify(prompt)], endOnId: 3 });
        expect(out.code).toBe(0);
        expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe(want);
      }
    });

    it("exits 1 when the proxy cannot start, with stdin still open, with or without the flag", async () => {
      const env = (flag: string | undefined) => envFor({ AOE_CLAUDE_INTERPRETERS: flag, AOE_ACP_PROXY_TRACE: join(dir, "no-such-dir", "trace.log") });
      for (const flag of ["1", undefined]) {
        const child = spawn(process.execPath, [PROXY, process.execPath, ACP_ADAPTER, "acp"], { stdio: ["pipe", "ignore", "ignore"], env: env(flag) });
        const code = await new Promise<number | null | "timeout">((resolve) => {
          const timer = setTimeout(() => resolve("timeout"), 5000);
          child.on("close", (c) => {
            clearTimeout(timer);
            resolve(c);
          });
        });
        child.kill();
        expect(code).toBe(1);
      }
    });
  });
});
