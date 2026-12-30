import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  FALLBACK_PROVIDER_VERSION,
  HEARTBEAT_MS,
  LOCK_NAME,
  LOCK_STALE_MS,
  PLUGIN_ID,
  REPLY_KEY,
  REPLY_NAME,
  SNAPSHOT_NAME,
  approvalTitle,
  approvalTitleMatches,
  buildApprovalPrompt,
  buildSnapshot,
  canonicalLaunchId,
  createCallStartedWatcher,
  describePermissionSuggestion,
  integrationPaths,
  isCallStartedFor,
  lockIsStale,
  ownsReport,
  parseProviderVersion,
  permissionDecision,
  permissionSuggestions,
  prepareApprovalReport,
  readPublishedReport,
  readReply,
  resolveInstanceId,
  sessionBindingAllows,
  sessionIdLeaf,
  shouldPublishApproval,
  validateReply,
  withDirectoryLock,
  writeOwnedReport,
  writeReport,
} from "../../claude-extension/scripts/report.mjs";

const SCRIPT = fileURLToPath(
  new URL("../../claude-extension/scripts/permission-request.mjs", import.meta.url),
);
const RETIRE_SCRIPT = fileURLToPath(
  new URL("../../claude-extension/scripts/retire-report.mjs", import.meta.url),
);
const LAUNCH_ID = "11111111-2222-3333-4444-555555555555";
const SESSION_ID = "abc123";

const scratch: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "aoe-claude-ext-"));
  scratch.push(dir);
  return dir;
}

function fakeClaude(binDir: string, output = "2.1.337 (Claude Code)"): void {
  mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, "claude");
  writeFileSync(file, `#!/bin/sh\necho "${output}"\n`);
  chmodSync(file, 0o755);
}

type HookInput = Record<string, unknown>;

function runScript(script: string, input: HookInput, env: Record<string, string>) {
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["AOE_INSTANCE_ID", "AOE_INTEGRATION_DIR", "AOE_SESSION_SOURCE", "AOE_AGENT_BIN"]) {
    delete inherited[name];
  }
  const child = spawn(process.execPath, [script], {
    env: { ...inherited, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
  child.stdin.end(JSON.stringify(input));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

function runHook(input: HookInput, env: Record<string, string>) {
  return runScript(SCRIPT, input, env);
}

function runRetire(input: HookInput, env: Record<string, string>) {
  return runScript(RETIRE_SCRIPT, input, env);
}

async function waitFor(check: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for hook");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function reportPath(dir: string): string {
  return path.join(dir, SNAPSHOT_NAME);
}

function replyPath(dir: string): string {
  return path.join(dir, REPLY_NAME);
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("companion plugin package", () => {
  it("declares the PermissionRequest bridge and lifecycle cleanup hooks", () => {
    const hooks = JSON.parse(
      readFileSync(new URL("../../claude-extension/hooks/hooks.json", import.meta.url), "utf8"),
    ) as {
      description: string;
      hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
    };
    const handlers = hooks.hooks.PermissionRequest.flatMap((group) => group.hooks);
    expect(handlers).toHaveLength(1);
    expect(handlers[0]).toMatchObject({
      type: "command",
      command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/permission-request.mjs"',
      timeout: 1800,
    });
    expect(handlers[0]).not.toHaveProperty("args");
    expect(String(handlers[0].command)).toContain("${CLAUDE_PLUGIN_ROOT}/scripts/permission-request.mjs");
    expect(hooks.description).toContain("1800 second timeout");

    const lifecycle = [
      "UserPromptSubmit",
      "PostToolUse",
      "PostToolUseFailure",
      "Stop",
      "StopFailure",
      "Interrupt",
      "SessionEnd",
    ];
    for (const event of lifecycle) {
      const retire = hooks.hooks[event].flatMap((group) => group.hooks);
      expect(retire, event).toHaveLength(1);
      expect(retire[0], event).toMatchObject({
        type: "command",
        command: 'node "${CLAUDE_PLUGIN_ROOT}/scripts/retire-report.mjs"',
      });
    }
  });
});

describe("report helpers", () => {
  it("names the report after the plugin id and fixes the schema", () => {
    expect(PLUGIN_ID).toBe("agent-of-empires.claude");
    expect(SNAPSHOT_NAME).toBe("integration-agent-of-empires.claude.json");
    expect(REPLY_NAME).toBe("integration-agent-of-empires.claude.reply.json");
    expect(HEARTBEAT_MS).toBeLessThan(15_000);
    expect(REPLY_KEY).toBe("F12");
  });

  it("derives the host and mounted integration directories", () => {
    expect(integrationPaths({}, 1000, "inst-1")).toEqual({
      root: "/tmp/aoe-hooks-1000",
      dir: "/tmp/aoe-hooks-1000/inst-1",
      sandboxed: false,
    });
    expect(integrationPaths({ AOE_INTEGRATION_DIR: "/tmp/aoe-hooks/inst-1" }, 0, "inst-1")).toEqual({
      root: "/tmp/aoe-hooks",
      dir: "/tmp/aoe-hooks/inst-1",
      sandboxed: true,
    });
    expect(integrationPaths({ AOE_INTEGRATION_DIR: "relative" }, 7, "inst-2").dir).toBe(
      "/tmp/aoe-hooks-7/inst-2",
    );
  });

  it("validates the instance id, launch id and sidecar leaf", () => {
    expect(resolveInstanceId({ AOE_INSTANCE_ID: "inst_1" })).toBe("inst_1");
    expect(resolveInstanceId({ AOE_INSTANCE_ID: "bad id" })).toBeUndefined();
    expect(resolveInstanceId({})).toBeUndefined();
    expect(canonicalLaunchId(LAUNCH_ID)).toBe(LAUNCH_ID);
    expect(canonicalLaunchId("not-a-launch")).toBeUndefined();
    expect(sessionIdLeaf(LAUNCH_ID)).toBe(`session_id.${LAUNCH_ID}`);
    expect(sessionIdLeaf(undefined)).toBe("session_id");
  });

  it("reads the provider version from claude --version output", () => {
    expect(parseProviderVersion("2.1.337 (Claude Code)")).toBe("2.1.337");
    expect(parseProviderVersion("v2.1.358")).toBe("2.1.358");
    expect(parseProviderVersion("no version")).toBeUndefined();
  });

  it("builds the approval prompt and decides whether it can be published", () => {
    const input = {
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "rm -rf node_modules" },
      permission_suggestions: [
        { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "rm -rf node_modules" }] },
      ],
    };
    expect(shouldPublishApproval(input)).toBe(true);
    expect(shouldPublishApproval({ ...input, permission_mode: "dontAsk" })).toBe(false);
    expect(shouldPublishApproval({ ...input, tool_name: "AskUserQuestion" })).toBe(false);
    expect(shouldPublishApproval({ ...input, hook_event_name: "Notification" })).toBe(false);
    const prompt = buildApprovalPrompt(input, "perm-1");
    expect(prompt).toEqual({
      kind: "approval",
      id: "perm-1",
      title:
        'Allow Bash: {"command":"rm -rf node_modules"}? Always allows: allow Bash(rm -rf node_modules) in this session only.',
      allow_always: true,
    });
    const noAlways = buildApprovalPrompt({ ...input, permission_suggestions: [] }, "perm-2");
    expect(noAlways).toEqual({
      kind: "approval",
      id: "perm-2",
      title: 'Allow Bash: {"command":"rm -rf node_modules"}?',
      allow_always: false,
    });
    expect(permissionSuggestions({ permission_suggestions: "no" })).toEqual([]);
  });

  it("publishes the full tool input as JSON without clipping or flattening", () => {
    const command = `echo ${'a'.repeat(300)} && rm -rf /important`;
    const prompt = buildApprovalPrompt(
      { tool_name: "Bash", tool_input: { command }, permission_suggestions: [] },
      "perm-long",
    );
    expect(prompt.title).toBe(`Allow Bash: ${JSON.stringify({ command })}?`);
    expect(prompt.title).not.toContain("…");
    expect(approvalTitle({ tool_name: "Bash", tool_input: { command } })).toContain(command);
    const report = prepareApprovalReport(
      {
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        tool_input: { command },
        session_id: SESSION_ID,
      },
      {
        env: {},
        instanceId: "inst-1",
        providerVersion: "2.1.337",
        writerPid: 1,
        promptId: "perm-long",
      },
    );
    expect(report?.snapshot.prompt?.title).toContain(JSON.stringify({ command }));

    const tricky = [
      [{ tool_name: "Bash", tool_input: { command: "echo ok # note\nrm -rf data" } }, '{"command":"echo ok # note\\nrm -rf data"}'],
      [{ tool_name: "Bash", tool_input: { command: "ls", dangerouslyDisableSandbox: true } }, '{"command":"ls","dangerouslyDisableSandbox":true}'],
      [{ tool_name: "Write", tool_input: { file_path: "/a/.zshrc", content: "export X=1\n" } }, '{"file_path":"/a/.zshrc","content":"export X=1\\n"}'],
      [{ tool_name: "Grep", tool_input: { path: "/repo", pattern: "TODO" } }, '{"path":"/repo","pattern":"TODO"}'],
      [{ tool_name: "ExitPlanMode", tool_input: { plan: "# Plan\nstep one" } }, '{"plan":"# Plan\\nstep one"}'],
    ] as const;
    for (const [input, json] of tricky) {
      const title = approvalTitle(input);
      expect(title).toBe(`Allow ${input.tool_name}: ${json}?`);
      expect(title).not.toContain("\n");
      expect(approvalTitleMatches(title, input.tool_name, input.tool_input)).toBe(true);
      expect(approvalTitleMatches(`${title} Always allows: allow in this session only.`, input.tool_name, input.tool_input)).toBe(true);
      expect(approvalTitleMatches("Allow Bash: other?", input.tool_name, input.tool_input)).toBe(false);
    }
  });

  it("does not publish an approval whose full input exceeds the report limit", () => {
    const largeInput = {
      hook_event_name: "PermissionRequest",
      tool_name: "Write",
      tool_input: { file_path: "/tmp/large.txt", content: "x".repeat(70_000) },
      session_id: SESSION_ID,
    };
    expect(
      prepareApprovalReport(largeInput, {
        env: {},
        instanceId: "inst-1",
        providerVersion: "2.1.337",
        writerPid: 1,
        promptId: "perm-huge",
      }),
    ).toBeUndefined();
    expect(approvalTitle(largeInput)).toContain("x".repeat(70_000));
    const bashInput = { ...largeInput, tool_name: "Bash", tool_input: { command: `echo ${'x'.repeat(70_000)}` } };
    expect(
      prepareApprovalReport(bashInput, {
        env: {},
        instanceId: "inst-1",
        providerVersion: "2.1.337",
        writerPid: 1,
        promptId: "perm-huge-bash",
      }),
    ).toBeUndefined();
  });

  it("exposes the destination and scope of every allow-always suggestion", () => {
    const sessionRule = { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "ls" }] };
    const localRule = { ...sessionRule, destination: "localSettings" };
    const wrap = (suggestions: unknown[]) => ({
      tool_name: "Bash",
      tool_input: { command: "ls" },
      permission_suggestions: suggestions,
    });
    const sessionPrompt = buildApprovalPrompt(wrap([sessionRule]), "perm-s");
    const localPrompt = buildApprovalPrompt(wrap([localRule]), "perm-l");
    expect(sessionPrompt.allow_always).toBe(true);
    expect(sessionPrompt.title).toContain("this session only");
    expect(localPrompt.allow_always).toBe(true);
    expect(localPrompt.title).toContain("local settings (persists for this project, local machine only)");
    expect(localPrompt.title).not.toBe(sessionPrompt.title);
    expect(buildApprovalPrompt(wrap([localRule, sessionRule]), "perm-b").title).toContain(";");
    expect(
      describePermissionSuggestion({ type: "setMode", mode: "acceptEdits", destination: "session" }),
    ).toBe("set permission mode to acceptEdits in this session only");
    expect(
      describePermissionSuggestion({ type: "addDirectories", destination: "projectSettings", directories: ["/tmp"] }),
    ).toBe("add directories /tmp in project settings (persists for this project, shared)");
    expect(
      describePermissionSuggestion({
        type: "removeRules",
        behavior: "allow",
        destination: "session",
        rules: [{ toolName: "Bash", ruleContent: "ls" }],
      }),
    ).toBe("remove allow rules Bash(ls) in this session only");
    expect(
      describePermissionSuggestion({
        type: "removeRules",
        behavior: "deny",
        destination: "userSettings",
        rules: [{ toolName: "Bash" }],
      }),
    ).toBe("remove deny rules Bash in user settings (persists for all projects)");
    expect(
      describePermissionSuggestion({
        type: "removeRules",
        destination: "session",
        rules: [{ toolName: "Bash" }],
      }),
    ).toBeUndefined();
    expect(describePermissionSuggestion({ type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "ls" }], extra: true })).toBeUndefined();
  });

  it("does not offer allow always when a suggestion cannot be described in full", () => {
    const unknown = { type: "unknownUpdate", destination: "session" };
    const prompt = buildApprovalPrompt(
      {
        tool_name: "Bash",
        tool_input: { command: "ls" },
        permission_suggestions: [unknown],
      },
      "perm-unknown",
    );
    expect(prompt).toEqual({
      kind: "approval",
      id: "perm-unknown",
      title: 'Allow Bash: {"command":"ls"}?',
      allow_always: false,
    });
    const suggestionFailure = { ...prompt, allow_always: true };
    expect(
      permissionDecision(suggestionFailure, { kind: "approval", choice: "allow_always" }, { command: "ls" }, [unknown]),
    ).toBeUndefined();
  });

  it("builds the waiting snapshot with non-empty reply keys", () => {
    const snapshot = buildSnapshot({
      instanceId: "inst-1",
      providerVersion: "2.1.337",
      providerSessionId: SESSION_ID,
      writerPid: 42,
      launchId: LAUNCH_ID,
      prompt: { kind: "approval", id: "perm-1", title: "Allow Bash", allow_always: false },
    });
    expect(snapshot).toEqual({
      schema_version: 1,
      instance_id: "inst-1",
      provider_version: "2.1.337",
      provider_session_id: SESSION_ID,
      writer_pid: 42,
      launch_id: LAUNCH_ID,
      revision: 1,
      status: "waiting",
      reply_keys: [REPLY_KEY],
      prompt: { kind: "approval", id: "perm-1", title: "Allow Bash", allow_always: false },
    });
  });

  it("accepts only a reply that names this exact prompt and offered choice", () => {
    const snapshot = buildSnapshot({
      instanceId: "inst-1",
      providerVersion: "2.1.337",
      providerSessionId: SESSION_ID,
      writerPid: 42,
      prompt: { kind: "approval", id: "perm-1", title: "Allow Bash", allow_always: false },
    });
    const base = {
      schema_version: 1,
      instance_id: "inst-1",
      provider_session_id: SESSION_ID,
      writer_pid: 42,
      revision: 1,
      prompt_id: "perm-1",
      response_id: randomUUID(),
      response: { kind: "approval", choice: "allow" },
    };
    expect(validateReply(base, snapshot)).toBe(true);
    expect(validateReply({ ...base, response: { kind: "approval", choice: "deny" } }, snapshot)).toBe(true);
    expect(validateReply({ ...base, response: { kind: "approval", choice: "allow_always" } }, snapshot)).toBe(false);
    expect(validateReply({ ...base, writer_pid: 43 }, snapshot)).toBe(false);
    expect(validateReply({ ...base, revision: 2 }, snapshot)).toBe(false);
    expect(validateReply({ ...base, prompt_id: "other" }, snapshot)).toBe(false);
    expect(validateReply({ ...base, response_id: "not-a-uuid" }, snapshot)).toBe(false);
    expect(validateReply({ ...base, response: { kind: "question", answers: [] } }, snapshot)).toBe(false);
    const always = { ...snapshot, prompt: { ...snapshot.prompt, allow_always: true } };
    expect(validateReply({ ...base, response: { kind: "approval", choice: "allow_always" } }, always)).toBe(true);
  });

  it("turns an approval choice into a PermissionRequest decision", () => {
    const prompt = { kind: "approval", id: "perm-1", title: "Allow Bash", allow_always: true };
    const toolInput = { command: "ls" };
    const suggestions = [
      { type: "addRules", behavior: "allow", destination: "session", rules: [{ toolName: "Bash", ruleContent: "ls" }] },
    ];
    expect(permissionDecision(prompt, { kind: "approval", choice: "allow" }, toolInput, suggestions)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedInput: toolInput },
      },
    });
    expect(permissionDecision(prompt, { kind: "approval", choice: "allow_always" }, toolInput, suggestions)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedInput: toolInput, updatedPermissions: suggestions },
      },
    });
    expect(permissionDecision({ ...prompt, allow_always: false }, { kind: "approval", choice: "allow_always" }, toolInput, suggestions)).toBeUndefined();
    expect(permissionDecision(prompt, { kind: "approval", choice: "deny" }, toolInput, suggestions)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "Denied in Agent of Empires" },
      },
    });
  });

  it("skips reports from a foreign agent or when the session-id sidecar names another conversation", () => {
    const input = {
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      session_id: SESSION_ID,
    };
    expect(
      prepareApprovalReport(input, {
        env: { AOE_AGENT_BIN: "codex" },
        instanceId: "inst-1",
        providerVersion: FALLBACK_PROVIDER_VERSION,
        writerPid: 1,
        promptId: "perm-1",
      }),
    ).toBeUndefined();
    expect(
      prepareApprovalReport(input, {
        env: {},
        instanceId: "inst-1",
        providerVersion: FALLBACK_PROVIDER_VERSION,
        writerPid: 1,
        promptId: "perm-1",
      })?.snapshot.provider_session_id,
    ).toBe(SESSION_ID);

    const dir = tempDir();
    expect(sessionBindingAllows(dir, "session_id", SESSION_ID)).toBe(true);
    writeFileSync(path.join(dir, "session_id"), "other\n");
    expect(sessionBindingAllows(dir, "session_id", SESSION_ID)).toBe(false);
    writeFileSync(path.join(dir, "session_id"), "bad value");
    expect(sessionBindingAllows(dir, "session_id", SESSION_ID)).toBe(true);
  });

  it("writes a private report atomically and reads a validated private reply", () => {
    const root = tempDir();
    const dir = path.join(root, "inst-1");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const snapshot = buildSnapshot({
      instanceId: "inst-1",
      providerVersion: "2.1.337",
      providerSessionId: SESSION_ID,
      writerPid: 42,
      prompt: { kind: "approval", id: "perm-1", title: "Allow Bash", allow_always: false },
    });
    writeReport(dir, snapshot, { sandboxed: true, uid: process.getuid?.() ?? 0 });
    expect(JSON.parse(readFileSync(reportPath(dir), "utf8"))).toEqual(snapshot);
    const reply = {
      schema_version: 1,
      instance_id: "inst-1",
      provider_session_id: SESSION_ID,
      writer_pid: 42,
      revision: 1,
      prompt_id: "perm-1",
      response_id: randomUUID(),
      response: { kind: "approval", choice: "allow" },
    };
    writeFileSync(replyPath(dir), JSON.stringify(reply), { mode: 0o600 });
    chmodSync(replyPath(dir), 0o600);
    expect(readReply(dir, process.getuid?.() ?? 0, snapshot, true)?.response).toEqual({
      kind: "approval",
      choice: "allow",
    });
    chmodSync(replyPath(dir), 0o644);
    expect(readReply(dir, process.getuid?.() ?? 0, snapshot, true)).toBeUndefined();

    expect(ownsReport(dir, snapshot)).toBe(true);
    expect(ownsReport(dir, { ...snapshot, prompt: { ...snapshot.prompt, id: "other" } })).toBe(false);
    expect(readPublishedReport(dir)).toEqual(snapshot);
  });

  it("checks ownership inside the lock for heartbeat writes", () => {
    const root = tempDir();
    const dir = path.join(root, "inst-1");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const first = buildSnapshot({
      instanceId: "inst-1",
      providerVersion: "2.1.337",
      providerSessionId: SESSION_ID,
      writerPid: 41,
      prompt: { kind: "approval", id: "perm-first", title: "Allow Bash", allow_always: false },
    });
    const newer = buildSnapshot({
      instanceId: "inst-1",
      providerVersion: "2.1.337",
      providerSessionId: SESSION_ID,
      writerPid: 42,
      prompt: { kind: "approval", id: "perm-newer", title: "Allow Bash", allow_always: false },
    });
    const options = { sandboxed: false, uid: process.getuid?.() ?? 0 };
    writeReport(dir, newer, options);
    expect(writeOwnedReport(dir, first, options)).toBe(false);
    expect(readPublishedReport(dir)).toEqual(newer);
    rmSync(reportPath(dir));
    expect(writeOwnedReport(dir, first, options)).toBe(false);
    expect(existsSync(reportPath(dir))).toBe(false);
  });

  it("reclaims a stale directory lock left by a dead process", () => {
    const dir = tempDir();
    const lockPath = path.join(dir, LOCK_NAME);
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: Number(dead.stdout), host: hostname(), started_at: Date.now() }),
      { mode: 0o600 },
    );
    expect(lockIsStale(lockPath)).toBe(true);
    let ran = false;
    withDirectoryLock(dir, () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it("allows only one hook at a time to reclaim a stale lock", () => {
    const dir = tempDir();
    const lockPath = path.join(dir, LOCK_NAME);
    const reclaimPath = `${lockPath}.reclaim`;
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    const stale = JSON.stringify({ pid: Number(dead.stdout), host: hostname(), started_at: Date.now() });
    writeFileSync(lockPath, stale, { mode: 0o600 });
    const holder = JSON.stringify({ pid: process.pid, host: hostname(), started_at: Date.now() });
    writeFileSync(reclaimPath, holder, { mode: 0o600 });
    expect(() => withDirectoryLock(dir, () => {})).toThrow("integration directory lock timed out");
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(stale);
    rmSync(reclaimPath);
    let ran = false;
    withDirectoryLock(dir, () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  }, 15_000);

  it("reclaims a lock whose holder cannot be checked only after the age deadline", () => {
    const dir = tempDir();
    const lockPath = path.join(dir, LOCK_NAME);
    const foreign = JSON.stringify({ pid: 1, host: "another-host", started_at: Date.now() });
    writeFileSync(lockPath, foreign, { mode: 0o600 });
    expect(lockIsStale(lockPath)).toBe(false);
    const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
    utimesSync(lockPath, old, old);
    expect(lockIsStale(lockPath)).toBe(true);
    let ran = false;
    withDirectoryLock(dir, () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    // A lock file from an older version has no holder metadata; age decides.
    writeFileSync(lockPath, "", { mode: 0o600 });
    expect(lockIsStale(lockPath)).toBe(false);
    utimesSync(lockPath, old, old);
    withDirectoryLock(dir, () => {
      ran = true;
    });
    expect(existsSync(lockPath)).toBe(false);
  });

  it(
    "respects a directory lock held by a live process",
    () => {
      const dir = tempDir();
      const lockPath = path.join(dir, LOCK_NAME);
      const holder = JSON.stringify({ pid: process.pid, host: hostname(), started_at: Date.now() });
      writeFileSync(lockPath, holder, { mode: 0o600 });
      expect(lockIsStale(lockPath)).toBe(false);
      let ran = false;
      expect(() =>
        withDirectoryLock(dir, () => {
          ran = true;
        }),
      ).toThrow("integration directory lock timed out");
      expect(ran).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
      expect(readFileSync(lockPath, "utf8")).toBe(holder);
    },
    15_000,
  );

  it("detects the transcript entry Claude writes when a permission is accepted", () => {
    const dir = tempDir();
    const transcript = path.join(dir, "session.jsonl");
    const toolInput = { command: "sleep 60" };
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "call-started", name: "Bash", input: toolInput })}\n`,
    );
    expect(isCallStartedFor({ type: "call-started", name: "Bash", input: toolInput }, "Bash", toolInput)).toBe(true);
    expect(isCallStartedFor({ type: "call-started", name: "Bash", input: { command: "ls" } }, "Bash", toolInput)).toBe(false);
    const watcher = createCallStartedWatcher(transcript, "Bash", toolInput);
    expect(watcher.check()).toBe(false);
    appendFileSync(transcript, `${JSON.stringify({ type: "call-started", name: "Write", input: { file_path: "/tmp/x" } })}\n`);
    expect(watcher.check()).toBe(false);
    appendFileSync(transcript, "not json\n");
    appendFileSync(
      transcript,
      `${JSON.stringify({ type: "call-started", name: "Bash", input: { command: "sleep 60" } })}\n`,
    );
    expect(watcher.check()).toBe(true);
    expect(createCallStartedWatcher(path.join(dir, "missing.jsonl"), "Bash", toolInput).check()).toBe(false);
  });
});

describe("PermissionRequest hook process", () => {
  const baseInput = {
    session_id: SESSION_ID,
    transcript_path: "/tmp/aoe-claude-ext-missing-transcript.jsonl",
    cwd: "/tmp/project",
    permission_mode: "default",
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "rm -rf node_modules", description: "Remove node_modules" },
    permission_suggestions: [
      { type: "addRules", behavior: "allow", destination: "localSettings", rules: [{ toolName: "Bash", ruleContent: "rm -rf node_modules" }] },
    ],
  };

  function setupEnv(): { dir: string; bin: string; env: Record<string, string> } {
    const root = tempDir();
    const dir = path.join(root, "inst-1");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const bin = path.join(root, "bin");
    fakeClaude(bin);
    return {
      dir,
      bin,
      env: {
        AOE_INSTANCE_ID: "inst-1",
        AOE_INTEGRATION_DIR: dir,
        AOE_SESSION_SOURCE: LAUNCH_ID,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      },
    };
  }

  type ReportShape = {
    instance_id: string;
    provider_session_id: string;
    writer_pid: number;
    revision: number;
    prompt: { id: string };
  };

  function validReply(report: ReportShape, choice: "allow" | "allow_always" | "deny"): Record<string, unknown> {
    return {
      schema_version: 1,
      instance_id: report.instance_id,
      provider_session_id: report.provider_session_id,
      writer_pid: report.writer_pid,
      revision: report.revision,
      prompt_id: report.prompt.id,
      response_id: randomUUID(),
      response: { kind: "approval", choice },
    };
  }

  it("publishes the waiting approval report and answers allow in-process", async () => {
    const { dir, env } = setupEnv();
    const hook = runHook(baseInput, env);
    await waitFor(() => existsSync(reportPath(dir)));
    const report = JSON.parse(readFileSync(reportPath(dir), "utf8")) as ReportShape & {
      prompt: { id: string; kind: string; title: string; allow_always: boolean };
    };
    expect(report).toMatchObject({
      schema_version: 1,
      instance_id: "inst-1",
      provider_version: "2.1.337",
      provider_session_id: SESSION_ID,
      writer_pid: hook.child.pid,
      launch_id: LAUNCH_ID,
      revision: 1,
      status: "waiting",
      reply_keys: [REPLY_KEY],
      prompt: {
        kind: "approval",
        title:
          'Allow Bash: {"command":"rm -rf node_modules","description":"Remove node_modules"}? Always allows: allow Bash(rm -rf node_modules) in local settings (persists for this project, local machine only).',
        allow_always: true,
      },
    });
    expect(report.prompt.id).toMatch(/^perm-/);
    const reply = validReply(report, "allow");
    writeFileSync(replyPath(dir), JSON.stringify(reply), { mode: 0o600 });
    chmodSync(replyPath(dir), 0o600);
    const result = await hook.done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow", updatedInput: baseInput.tool_input },
      },
    });
    expect(existsSync(reportPath(dir))).toBe(false);
    expect(existsSync(replyPath(dir))).toBe(false);
  });

  it("still writes the decision when cleanup cannot take the lock", async () => {
    const { dir, env } = setupEnv();
    const hook = runHook(baseInput, env);
    await waitFor(() => existsSync(reportPath(dir)));
    const report = JSON.parse(readFileSync(reportPath(dir), "utf8")) as ReportShape;
    writeFileSync(
      path.join(dir, LOCK_NAME),
      JSON.stringify({ pid: process.pid, host: hostname(), started_at: Date.now() }),
      { mode: 0o600 },
    );
    writeFileSync(replyPath(dir), JSON.stringify(validReply(report, "allow")), { mode: 0o600 });
    chmodSync(replyPath(dir), 0o600);
    const result = await hook.done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe("allow");
    expect(existsSync(replyPath(dir))).toBe(false);
  }, 15_000);

  it("answers allow_always with the permission suggestions and deny with a reason", async () => {
    for (const choice of ["allow_always", "deny"] as const) {
      const { dir, env } = setupEnv();
      const hook = runHook(baseInput, env);
      await waitFor(() => existsSync(reportPath(dir)));
      const report = JSON.parse(readFileSync(reportPath(dir), "utf8")) as ReportShape;
      writeFileSync(replyPath(dir), JSON.stringify(validReply(report, choice)), { mode: 0o600 });
      chmodSync(replyPath(dir), 0o600);
      const result = await hook.done;
      expect(result.code, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout);
      if (choice === "allow_always") {
        expect(output.hookSpecificOutput.decision).toEqual({
          behavior: "allow",
          updatedInput: baseInput.tool_input,
          updatedPermissions: baseInput.permission_suggestions,
        });
      } else {
        expect(output.hookSpecificOutput.decision).toEqual({
          behavior: "deny",
          message: "Denied in Agent of Empires",
        });
      }
      expect(existsSync(reportPath(dir))).toBe(false);
    }
  });

  it("retires the report and exits when Claude accepts the dialog in the terminal", async () => {
    const { dir, env } = setupEnv();
    const transcript = path.join(dir, "transcript.jsonl");
    writeFileSync(transcript, "");
    const input = { ...baseInput, transcript_path: transcript };
    const hook = runHook(input, env);
    await waitFor(() => existsSync(reportPath(dir)));
    appendFileSync(
      transcript,
      `${JSON.stringify({ type: "call-started", name: "Bash", input: input.tool_input })}\n`,
    );
    const result = await hook.done;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(existsSync(reportPath(dir))).toBe(false);
  });

  it("stops publishing when another live prompt owns the report", async () => {
    const { dir, env } = setupEnv();
    const first = runHook({ ...baseInput, tool_input: { command: "touch m1" }, permission_suggestions: [] }, env);
    await waitFor(() => existsSync(reportPath(dir)));
    const firstReport = readPublishedReport(dir) as ReportShape;
    const second = runHook({ ...baseInput, tool_input: { command: "touch m2" }, permission_suggestions: [] }, env);
    await waitFor(() => {
      const current = readPublishedReport(dir) as ReportShape | undefined;
      return current?.writer_pid === second.child.pid && current.prompt.id !== firstReport.prompt.id;
    });
    const firstResult = await first.done;
    expect(firstResult.code, firstResult.stderr).toBe(0);
    const current = readPublishedReport(dir) as ReportShape;
    expect(current.writer_pid).toBe(second.child.pid);
    expect(current.prompt.title).toBe('Allow Bash: {"command":"touch m2"}?');
    writeFileSync(replyPath(dir), JSON.stringify(validReply(current, "allow")), { mode: 0o600 });
    chmodSync(replyPath(dir), 0o600);
    const secondResult = await second.done;
    expect(secondResult.code, secondResult.stderr).toBe(0);
    expect(JSON.parse(secondResult.stdout).hookSpecificOutput.decision.behavior).toBe("allow");
    expect(existsSync(reportPath(dir))).toBe(false);
  });

  it("preserves a pending report when an earlier call has the same tool and input", async () => {
    const { dir, env } = setupEnv();
    const hook = runHook(baseInput, env);
    await waitFor(() => existsSync(reportPath(dir)));
    const report = JSON.parse(readFileSync(reportPath(dir), "utf8")) as ReportShape;

    const mismatch = await runRetire(
      { ...baseInput, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "touch other" } },
      env,
    ).done;
    expect(mismatch.code, mismatch.stderr).toBe(0);
    expect(existsSync(reportPath(dir))).toBe(true);

    const foreignSession = await runRetire(
      { ...baseInput, hook_event_name: "Stop", session_id: "another-session" },
      env,
    ).done;
    expect(foreignSession.code).toBe(0);
    expect(existsSync(reportPath(dir))).toBe(true);

    for (const event of ["PostToolUse", "PostToolUseFailure"] as const) {
      const matching = await runRetire(
        { ...baseInput, hook_event_name: event, tool_use_id: "toolu_earlier" },
        env,
      ).done;
      expect(matching.code, matching.stderr).toBe(0);
      expect(existsSync(reportPath(dir)), event).toBe(true);
    }

    writeFileSync(replyPath(dir), JSON.stringify(validReply(report, "allow")), { mode: 0o600 });
    chmodSync(replyPath(dir), 0o600);
    const result = await hook.done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior).toBe("allow");
    expect(existsSync(reportPath(dir))).toBe(false);
  });

  it("retires the report on stop or a new prompt", async () => {
    for (const event of ["Stop", "UserPromptSubmit", "SessionEnd"] as const) {
      const { dir, env } = setupEnv();
      const hook = runHook(baseInput, env);
      await waitFor(() => existsSync(reportPath(dir)));
      const retired = await runRetire({ ...baseInput, hook_event_name: event }, env).done;
      expect(retired.code, retired.stderr).toBe(0);
      expect(existsSync(reportPath(dir)), event).toBe(false);
      const result = await hook.done;
      expect(result.code, result.stderr).toBe(0);
    }
  });

  it("does nothing outside an AoE instance, for a foreign session, or skipped tools", async () => {
    const { dir, env } = setupEnv();
    writeFileSync(path.join(dir, `session_id.${LAUNCH_ID}`), "another-session");
    const foreign = await runHook(baseInput, env).done;
    expect(foreign.code).toBe(0);
    expect(foreign.stdout).toBe("");
    expect(existsSync(reportPath(dir))).toBe(false);
    rmSync(path.join(dir, `session_id.${LAUNCH_ID}`));

    const skipCases: Array<[Record<string, unknown>, Record<string, string>]> = [
      [baseInput, { PATH: env.PATH }],
      [{ ...baseInput, tool_name: "AskUserQuestion" }, env],
      [{ ...baseInput, permission_mode: "dontAsk" }, env],
      [{ ...baseInput, permission_mode: "bypassPermissions" }, env],
      [{ ...baseInput, hook_event_name: "Notification" }, env],
    ];
    for (const [input, caseEnv] of skipCases) {
      const result = await runHook(input, caseEnv).done;
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(existsSync(reportPath(dir))).toBe(false);
    }
  });

  it("resolves pending approvals when terminal answer is received before first report write", async () => {
    const { dir, bin, env } = setupEnv();
    const transcript = path.join(dir, "transcript.jsonl");
    writeFileSync(transcript, "");
    // A slow `claude --version` gives time for the terminal answer to arrive
    // while the version lookup blocks the hook setup. The fake claude creates
    // a marker after the hook has recorded the transcript position.
    const marker = path.join(dir, "claude-started");
    writeFileSync(
      path.join(bin, "claude"),
      `#!/bin/sh\ntouch '${marker}'\nsleep 0.6\necho "2.1.337 (Claude Code)"\n`,
    );
    chmodSync(path.join(bin, "claude"), 0o755);
    const input = {
      ...baseInput,
      transcript_path: transcript,
      tool_input: { command: "sleep 60", description: "Sleep for 60s" },
      permission_suggestions: [],
    };
    const hook = runHook(input, env);
    await waitFor(() => existsSync(marker));
    appendFileSync(
      transcript,
      `${JSON.stringify({ type: "call-started", name: "Bash", input: input.tool_input })}\n`,
    );
    const result = await hook.done;
    expect(result.code, result.stderr).toBe(0);
    // No report file should exist because it was resolved before publication
    expect(existsSync(reportPath(dir))).toBe(false);
    expect(result.stdout).toBe("");
  });
});
