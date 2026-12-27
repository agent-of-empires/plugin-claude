import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");

export function pinnedVersion(): string {
  const text = fs.readFileSync(path.join(repoRoot, "tests/aoe-pin.toml"), "utf8");
  const match = /^version\s*=\s*"([^"]+)"/m.exec(text);
  if (!match) throw new Error("tests/aoe-pin.toml has no version");
  return match[1];
}

function assetName(): string {
  const osName = { darwin: "darwin", linux: "linux" }[process.platform as string];
  const arch = { x64: "amd64", arm64: "arm64" }[process.arch as string];
  if (!osName || !arch) throw new Error(`unsupported platform ${process.platform}/${process.arch}`);
  return `aoe-${osName}-${arch}`;
}

async function download(url: string): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

let downloadDir = "";

/** Download the pinned aoe release into a private per-run dir, check it against the published .sha256 and extract it. Returns the binary path. */
export async function ensureAoe(): Promise<string> {
  const version = pinnedVersion();
  const name = assetName();
  downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), "aoe-dl-"));
  const bin = path.join(downloadDir, "aoe");

  const base = `https://github.com/agent-of-empires/agent-of-empires/releases/download/v${version}/${name}.tar.gz`;
  const [tarball, sumFile] = await Promise.all([download(base), download(`${base}.sha256`)]);
  const expected = sumFile.toString("utf8").trim().split(/\s+/)[0];
  const actual = createHash("sha256").update(tarball).digest("hex");
  if (actual !== expected) throw new Error(`sha256 mismatch for ${name}: ${actual} != ${expected}`);

  const archive = path.join(downloadDir, `${name}.tar.gz`);
  fs.writeFileSync(archive, tarball);
  execFileSync("tar", ["-xzf", archive, "-C", downloadDir]);
  // The tarball holds a top-level file named like the asset, not `aoe`.
  const extracted = path.join(downloadDir, name);
  fs.renameSync(extracted, bin);
  fs.chmodSync(bin, 0o755);
  return bin;
}

/** Remove the per-run download dir made by ensureAoe(). */
export function cleanupAoe(): void {
  if (downloadDir) fs.rmSync(downloadDir, { recursive: true, force: true });
  downloadDir = "";
}

/** Short path: the daemon's Unix socket path is length limited (os.tmpdir() is too long on macOS). */
export function makeThrowawayHome(): string {
  return fs.mkdtempSync("/tmp/aoe-");
}

/**
 * Copy the plugin source (tracked and untracked, not ignored) into a fresh dir.
 * The host rejects a plugin tree with symlinks, and node_modules/.bin has them.
 */
export function stageSource(dest: string): string {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const target = path.join(dest, "plugin");
  for (const file of files) {
    const from = path.join(repoRoot, file);
    if (!fs.existsSync(from)) continue; // deleted but still indexed
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.copyFileSync(from, path.join(target, file));
  }
  return target;
}

/** Developer env vars that change how aoe finds or starts its daemon; core's e2e harness clears the same ones. */
const AOE_ENV_VARS = [
  "AGENT_OF_EMPIRES_DEBUG",
  "AOE_LOG_LEVEL",
  "AOE_NO_AUTOSTART",
  "AOE_DAEMON_URL",
  "AOE_DAEMON_TOKEN",
  "AOE_DASHBOARD_URL",
  "AOE_SERVE_PORT",
  "AGENT_OF_EMPIRES_PROFILE",
  "AOE_ACP_ADAPTERS_DIR",
  "AOE_ACP_NODE",
  "AOE_CLAUDE_INTERPRETERS",
  "CLAUDE_CONFIG_DIR",
  "NOTIFY_SOCKET",
  "XPC_SERVICE_NAME",
];

/** Copy of process.env without the developer's aoe settings. */
export function cleanAoeEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of AOE_ENV_VARS) delete env[name];
  return env;
}

/** A throwaway HOME with a recording `claude` stub on PATH and its own tmux socket. */
export interface AoeSandbox {
  home: string;
  /** File the stub writes its argv to: `$0` first, then one argument per line. */
  record: string;
  run(args: string[]): SpawnSyncReturns<string>;
}

/**
 * Install a `claude` stub that records its argv to a file under HOME and exits 0.
 * The record path is embedded in the script: the stub runs in a tmux pane, which does
 * not inherit this process's env. `--help` and `--version` answer without recording,
 * because aoe probes them (the help lists the session-name flags the manifests use).
 * The record is written then renamed, so a poller never reads a partial file.
 */
export function installRecordingClaude(home: string): { binDir: string; record: string } {
  const binDir = path.join(home, "path-bin");
  const record = path.join(home, "claude.argv");
  fs.mkdirSync(binDir, { recursive: true });
  const script = [
    "#!/bin/sh",
    `case "$1" in`,
    `  --help) printf '%s\\n' '  --name <name>' '  --x-name <name>'; exit 0;;`,
    `  --version) echo '2.0.0 (Claude Code)'; exit 0;;`,
    `esac`,
    `printf '%s\\n' "$0" "$@" > '${record}.tmp'`,
    `mv '${record}.tmp' '${record}'`,
    `exit 0`,
    ``,
  ].join("\n");
  fs.writeFileSync(path.join(binDir, "claude"), script, { mode: 0o755 });
  return { binDir, record };
}

/**
 * Install a stub named `name` in the sandbox PATH dir. It answers `--version` with exit 0 and
 * otherwise writes `dispatched` to the returned marker file, so a test can show it never ran.
 */
export function installMarkerStub(home: string, name: string): string {
  const binDir = path.join(home, "path-bin");
  const marker = path.join(home, `${name}.dispatched`);
  fs.mkdirSync(binDir, { recursive: true });
  const script = `#!/bin/sh\n[ "$1" = --version ] && exit 0\nprintf dispatched > '${marker}'\n`;
  fs.writeFileSync(path.join(binDir, name), script, { mode: 0o755 });
  return marker;
}

/**
 * Make a short-path HOME that holds a recording `claude`, a private tmux socket and a
 * seeded config, and return a runner for the pinned aoe binary inside it. The config
 * dir is created up front so macOS picks the XDG layout, as Linux does.
 */
export function makeSandbox(aoe: string, extraEnv: NodeJS.ProcessEnv = {}): AoeSandbox {
  const home = makeThrowawayHome();
  const { binDir, record } = installRecordingClaude(home);
  // A login shell would rebuild PATH and could reach a real `claude` ahead of the stub (macOS
  // path_helper), so drop `-l` in both the `-lc <cmd>` and the `-l <script>` forms core uses.
  const shell = path.join(home, "plain-shell");
  fs.writeFileSync(
    shell,
    '#!/bin/sh\n[ "${1-}" = -lc ] && { shift; exec /bin/sh -c "$@"; }\n[ "${1-}" = -l ] && shift\nexec /bin/sh "$@"\n',
    { mode: 0o755 },
  );
  const configDir = path.join(home, ".config", "agent-of-empires");
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, "config.toml"),
    [
      "[updates]",
      'update_check_mode = "off"',
      "[session]",
      "pre_trust_agent_folders = true",
      "[acp]",
      'structured_view = "off"',
      "[systemd]",
      "enabled = false",
      "[app_state]",
      "has_seen_welcome = true",
      "has_responded_to_telemetry = true",
      "",
    ].join("\n"),
  );
  const env: NodeJS.ProcessEnv = {
    ...cleanAoeEnv(),
    HOME: home,
    XDG_CONFIG_HOME: "",
    XDG_DATA_HOME: "",
    XDG_STATE_HOME: "",
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    SHELL: shell,
    AOE_TMUX_SOCKET: path.join(home, "tmux.sock"),
    ...extraEnv,
  };
  const run = (args: string[]) => spawnSync(aoe, args, { cwd: home, encoding: "utf8", env, timeout: 240_000 });
  return { home, record, run };
}

/** Dev-install the staged plugin; `edit` rewrites the staged manifest first. */
export function install(box: AoeSandbox, edit?: (text: string) => string): void {
  const plugin = stageSource(box.home);
  if (edit) {
    const file = path.join(plugin, "aoe-plugin.toml");
    fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
  }
  const result = box.run(["plugin", "install", "--dev", "--yes", plugin]);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
}

export function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`aoe-plugin.toml no longer holds ${from}`);
  return text.replace(from, to);
}

/** Add a session on a fresh project dir, launch it, and return the argv the stub recorded. */
export async function launch(box: AoeSandbox, args: string[] = []): Promise<{ project: string; argv: string[] }> {
  // The real path: aoe canonicalizes the project before it writes the trust record.
  const project = fs.realpathSync(fs.mkdtempSync(path.join(box.home, "proj-")));
  fs.rmSync(box.record, { force: true });
  const add = box.run(["add", project, "--tool", "claude", "--terminal-view", "--launch", ...args]);
  // The stub exits at once, so aoe reports "launch not confirmed" with a non-zero status after
  // it has spawned the agent. The session must exist; the record file proves the launch.
  expect(add.stdout, `${add.stdout}\n${add.stderr}`).toContain("Added session");
  return { project, argv: (await waitForRecord(box.record)).slice(1) };
}

export interface Settings {
  theme?: string;
  hooks: Record<string, { hooks: { command: string }[] }[]>;
}

/** Write a settings file that holds a user's own hook and key, which aoe must keep. */
export function seedUserSettings(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const user = { theme: "dark", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo user-stop" }] }] } };
  fs.writeFileSync(file, JSON.stringify(user));
}

export function approveHooks(box: AoeSandbox): void {
  const approve = box.run(["hooks", "approve"]);
  expect(approve.status, `${approve.stdout}\n${approve.stderr}`).toBe(0);
}

export interface Trust {
  projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
}

export const readJson = <T>(file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as T;

/**
 * Tear a sandbox down: kill the tmux server on its private socket, stop the daemon and drop
 * the HOME. A daemon that will not stop fails the run and keeps the HOME, its only handle.
 */
export function teardownSandbox(box: Pick<AoeSandbox, "home" | "run">): void {
  // Fails harmlessly when the stub's exit already ended the last tmux session.
  spawnSync("tmux", ["-S", path.join(box.home, "tmux.sock"), "kill-server"], { encoding: "utf8" });
  const stop = box.run(["serve", "--stop"]);
  if (stop.status !== 0 && !stop.stderr?.includes("No running daemon found")) {
    const output = [stop.stdout, stop.stderr, stop.error?.message].filter(Boolean).join("\n");
    throw new Error(`aoe serve --stop exited ${stop.status}, HOME kept at ${box.home}\n${output}`);
  }
  fs.rmSync(box.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Wait for the stub's record file and return its lines: `$0`, then the arguments. */
export async function waitForRecord(record: string, timeoutMs = 30_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(record)) return fs.readFileSync(record, "utf8").trimEnd().split("\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`claude stub never wrote ${record}`);
}
