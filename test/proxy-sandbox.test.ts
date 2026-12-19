// The sandboxed launch shape: claude-proxy in front of `docker exec ... --env-file /dev/fd/9`,
// with a fake docker on PATH. Spawns the generated launcher (run `npm run build` first).
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROXY = join(ROOT, ".aoe-build/dist/proxy.js");
const LAUNCHER = join(ROOT, ".aoe-build/node/bin/claude-proxy");
const ADAPTER = fileURLToPath(new URL("./proxy-sdk/fixtures/adapter.mjs", import.meta.url));

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } };

let dir = "";

beforeAll(() => {
  if (!existsSync(PROXY)) {
    throw new Error("missing .aoe-build/dist/proxy.js: run `npm run build` first");
  }
  execFileSync(process.execPath, ["scripts/write-aoe-wrapper.mjs"], { cwd: ROOT, stdio: "ignore" });
  dir = mkdtempSync(join(tmpdir(), "claude-proxy-sandbox-"));
  mkdirSync(join(dir, "bin"));
  // Records its argv, fd 9 and environment, then becomes a fixture ACP adapter.
  const docker = join(dir, "bin/docker");
  writeFileSync(
    docker,
    `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done > '${dir}/argv'
cat <&9 > '${dir}/fd9'
env > '${dir}/env'
exec '${process.execPath}' '${ADAPTER}' acp
`,
  );
  chmodSync(docker, 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("claude-proxy in front of a sandboxed adapter", () => {
  it("passes the docker argv and fd 9 through and keeps the launch config out of the adapter env", () => {
    const envFile = join(dir, "sandbox.env");
    writeFileSync(envFile, "SANDBOX_VAR=1\n");
    const launchConfig = join(dir, "launch.json");
    writeFileSync(launchConfig, JSON.stringify({ version: 1, session_id: "s1", container_id: "ctr", store_root: "/store" }));
    const argv = ["docker", "exec", "-i", "-w", "/w", "--env-file", "/dev/fd/9", "ctr", "adapter-name"];

    const fd = openSync(envFile, "r");
    try {
      const out = spawnSync(LAUNCHER, argv, {
        input: JSON.stringify(initialize) + "\n",
        encoding: "utf8",
        stdio: ["pipe", "pipe", "inherit", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", fd],
        env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, AOE_PROXY_LAUNCH_CONFIG: launchConfig },
        timeout: 30_000,
      });
      expect(out.status).toBe(0);
      const hello = JSON.parse(out.stdout.split("\n")[0]);
      expect(hello.result._meta.aoe.proxy.plugin_id).toBe("agent-of-empires.claude");
    } finally {
      closeSync(fd);
    }

    expect(readFileSync(join(dir, "argv"), "utf8")).toBe(argv.slice(1).join("\n") + "\n");
    expect(readFileSync(join(dir, "fd9"), "utf8")).toBe("SANDBOX_VAR=1\n");
    expect(readFileSync(join(dir, "env"), "utf8")).not.toContain("AOE_PROXY_LAUNCH_CONFIG");
  });
});
