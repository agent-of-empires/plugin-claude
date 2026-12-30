// Provider report and reply primitives for the Claude Code companion extension.
//
// The host reads `integration-<plugin id>.json` from the session's private hook
// directory (`/tmp/aoe-hooks-<effective uid>/<instance id>/`, or the directory in
// `AOE_INTEGRATION_DIR` inside a sandbox) and writes
// `integration-<plugin id>.reply.json` there when the user answers the prompt.
// See docs/plugin-api.md "Report and reply files" in agent-of-empires.

import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";

/** Must match `id` in aoe-plugin.toml: the report file is named after it. */
export const PLUGIN_ID = "agent-of-empires.claude";
export const SCHEMA_VERSION = 1;
export const SNAPSHOT_NAME = `integration-${PLUGIN_ID}.json`;
export const REPLY_NAME = `integration-${PLUGIN_ID}.reply.json`;
/** The wake key the host sends after writing a reply. The hook answers in-process. */
export const REPLY_KEY = "F12";
export const HEARTBEAT_MS = 5_000;
export const POLL_MS = 200;
export const MAX_REPORT_BYTES = 64 * 1024;
export const FALLBACK_PROVIDER_VERSION = "1.0.0";
export const SESSION_SOURCE_ENV = "AOE_SESSION_SOURCE";
export const INTEGRATION_DIR_ENV = "AOE_INTEGRATION_DIR";
export const SESSION_ID_NAME = "session_id";
export const LOCK_NAME = ".integration.lock";
export const LOCK_TIMEOUT_MS = 5_000;
/** A lock older than this is stale even when its holder cannot be checked. */
export const LOCK_STALE_MS = 30_000;
/** A reclaim lock is held briefly, so an abandoned one is stale sooner. */
const RECLAIM_LOCK_STALE_MS = LOCK_TIMEOUT_MS * 2;
const HOSTNAME = hostname();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CANONICAL_LAUNCH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// Tools whose PermissionRequest dialog is a question, not an approval.
export const SKIP_TOOLS = new Set(["AskUserQuestion"]);

function sleepSync(ms) {
  const start = Date.now();
  while (Date.now() - start < ms) {}
}

function lockHolderAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return isRecord(error) && error.code === "EPERM";
  }
}

/// Reads the lock file and its metadata. Returns undefined when the lock is
/// gone or cannot be read as a regular file.
function readLockHolder(lockPath) {
  let descriptor;
  try {
    descriptor = openSync(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) return undefined;
    const text = readFileSync(descriptor, "utf8");
    let holder;
    try {
      holder = JSON.parse(text);
    } catch {
      holder = undefined;
    }
    return { stat, holder: isRecord(holder) ? holder : undefined };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/// A lock is stale when its recorded holder on this host is dead, or when it is
/// older than the age deadline (another host, unknown content, or a hung
/// holder). A live holder on this host is protected until the age deadline.
function lockStateIsStale(state, now, staleMs = LOCK_STALE_MS) {
  const age = now - state.stat.mtimeMs;
  const holder = state.holder;
  if (
    holder &&
    typeof holder.host === "string" &&
    Number.isInteger(holder.pid) &&
    holder.pid > 0 &&
    holder.host === HOSTNAME &&
    holder.pid !== process.pid
  ) {
    if (!lockHolderAlive(holder.pid)) return true;
  }
  return age > staleMs;
}

export function lockIsStale(lockPath, now = Date.now()) {
  const state = readLockHolder(lockPath);
  return state ? lockStateIsStale(state, now) : false;
}

/// Removes a stale lock. A separate exclusive reclaim lock makes only one hook
/// at a time check and remove a stale lock, so a reclaimer cannot rename a live
/// lock that replaced the stale one. The rename aside still checks the inode in
/// case the stale holder woke, released its lock, and a fresh lock appeared.
function reclaimStaleLock(lockPath) {
  const reclaimPath = `${lockPath}.reclaim`;
  let descriptor;
  let reclaimInode;
  try {
    descriptor = openSync(
      reclaimPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") return;
    // Clear a reclaim lock left by a dead process or an old one.
    const state = readLockHolder(reclaimPath);
    if (state && lockStateIsStale(state, Date.now(), RECLAIM_LOCK_STALE_MS)) {
      try {
        unlinkSync(reclaimPath);
      } catch {
        // Another hook cleared it first.
      }
    }
    return;
  }
  try {
    try {
      const stat = fstatSync(descriptor);
      reclaimInode = { dev: stat.dev, ino: stat.ino };
      writeFileSync(
        descriptor,
        JSON.stringify({ pid: process.pid, host: HOSTNAME, started_at: Date.now() }),
      );
    } catch {
      // Best effort: the inode guard still removes only our own reclaim lock.
    }
    const state = readLockHolder(lockPath);
    if (!state) return;
    if (!lockStateIsStale(state, Date.now())) return;
    const aside = `${lockPath}.${process.pid}.${randomBytes(6).toString("hex")}.stale`;
    try {
      renameSync(lockPath, aside);
    } catch {
      return;
    }
    try {
      const moved = lstatSync(aside);
      if (moved.dev === state.stat.dev && moved.ino === state.stat.ino) {
        unlinkSync(aside);
        return;
      }
      // The stale holder woke before the rename: restore the fresh lock when
      // the lock path is still free.
      try {
        linkSync(aside, lockPath);
      } catch {
        // Another hook already created a lock at the path.
      }
      unlinkSync(aside);
    } catch {
      // Best effort: another hook may have reclaimed or replaced the lock.
    }
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // Nothing to close.
    }
    try {
      const stat = lstatSync(reclaimPath);
      if (
        !reclaimInode ||
        (stat.dev === reclaimInode.dev && stat.ino === reclaimInode.ino)
      ) {
        unlinkSync(reclaimPath);
      }
    } catch {
      // Nothing to remove.
    }
  }
}

/** Synchronous directory lock shared by report publishers and retirement. */
export function withDirectoryLock(dir, callback) {
  const lockPath = path.join(dir, LOCK_NAME);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const identity = JSON.stringify({ pid: process.pid, host: HOSTNAME, started_at: Date.now() });
  for (;;) {
    let descriptor;
    let inode;
    try {
      descriptor = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST") throw error;
      reclaimStaleLock(lockPath);
      if (Date.now() > deadline) throw new Error("integration directory lock timed out");
      sleepSync(1);
      continue;
    }
    try {
      const stat = fstatSync(descriptor);
      inode = { dev: stat.dev, ino: stat.ino };
      // Record the holder so later hooks can reclaim this lock if we are killed.
      writeFileSync(descriptor, identity);
    } catch (error) {
      try {
        closeSync(descriptor);
      } catch {
        // Nothing to close.
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // Nothing to remove.
      }
      throw error;
    }
    try {
      return callback();
    } finally {
      try {
        closeSync(descriptor);
      } catch {
        // Nothing to close.
      }
      try {
        const stat = lstatSync(lockPath);
        // Remove only our own lock, never one that reclaimed and replaced it.
        if (inode && stat.dev === inode.dev && stat.ino === inode.ino) unlinkSync(lockPath);
      } catch {
        // Nothing to remove.
      }
    }
  }
}

export function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function resolveInstanceId(env) {
  const direct = env.AOE_INSTANCE_ID?.trim();
  return direct && INSTANCE_ID.test(direct) ? direct : undefined;
}

/** Only a canonical launch id scopes the sidecar or the sandboxed report. */
export function canonicalLaunchId(source) {
  const trimmed = source?.trim();
  return trimmed && CANONICAL_LAUNCH.test(trimmed) ? trimmed : undefined;
}

/** Mirrors the host's leaf rule for the session-id sidecar. */
export function sessionIdLeaf(source) {
  const launch = canonicalLaunchId(source);
  return launch ? `${SESSION_ID_NAME}.${launch}` : SESSION_ID_NAME;
}

export function integrationDirectory(uid, instanceId) {
  return path.join("/tmp", `aoe-hooks-${uid}`, instanceId);
}

/// A mounted integration directory means a sandboxed provider: the host bind
/// mounts the instance hook directory there and sets AOE_INTEGRATION_DIR.
export function integrationPaths(env, uid, instanceId) {
  const configured = env[INTEGRATION_DIR_ENV]?.trim();
  if (configured && path.isAbsolute(configured)) {
    return { root: path.dirname(configured), dir: configured, sandboxed: true };
  }
  const dir = integrationDirectory(uid, instanceId);
  return { root: path.dirname(dir), dir, sandboxed: false };
}

function safeDirectory(dir, uid, sandboxed, parent) {
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    // A sandboxed provider sees the host-owned mount as another uid. Its parent
    // is created by the container runtime, not by the host's private directory.
    if (sandboxed && parent) return true;
    return (stat.mode & 0o7777) === 0o700 && (sandboxed || stat.uid === uid);
  } catch {
    return false;
  }
}

export function ensureIntegrationDirectory(paths, uid) {
  if (!paths.sandboxed) {
    for (const dir of [paths.root, paths.dir]) {
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if (!isRecord(error) || error.code !== "EEXIST") return false;
      }
    }
  }
  return (
    safeDirectory(paths.root, uid, paths.sandboxed, true) &&
    safeDirectory(paths.dir, uid, paths.sandboxed, false)
  );
}

/// Same guard as the host's session-id hook: Claude's background daemon hands a
/// pane's AOE_* environment to every conversation it runs, so a hook carrying a
/// foreign session_id must not publish into the pane's report.
export function sessionBindingAllows(dir, leaf, sessionId) {
  let bound = "";
  try {
    bound = readFileSync(path.join(dir, leaf), "utf8").trim();
  } catch {
    return true;
  }
  if (!/^[A-Za-z0-9._-]{1,256}$/.test(bound)) return true;
  return bound === sessionId;
}

export function parseProviderVersion(text) {
  const match = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(text ?? "");
  return match?.[1];
}

function toolInputJson(toolInput) {
  if (toolInput === undefined) return "";
  try {
    return JSON.stringify(toolInput) ?? "";
  } catch {
    return "";
  }
}

export function approvalTitle(input, alwaysScope) {
  const tool = typeof input.tool_name === "string" ? input.tool_name : "tool";
  // Publish the whole operation as JSON. The host report has no separate detail
  // field, and an approval must show every field it authorizes. JSON.stringify
  // keeps newlines escaped and the existing report-size fallback leaves inputs
  // that cannot fit to Claude's own dialog.
  const detail = toolInputJson(input.tool_input);
  const base = detail === "" ? `Allow ${tool}?` : `Allow ${tool}: ${detail}?`;
  return alwaysScope ? `${base} Always allows: ${alwaysScope}.` : base;
}

export function approvalTitleMatches(title, toolName, toolInput) {
  if (typeof title !== "string") return false;
  const base = approvalTitle({ tool_name: toolName, tool_input: toolInput });
  return title === base || title.startsWith(`${base} Always allows: `);
}

export function permissionSuggestions(input) {
  return Array.isArray(input.permission_suggestions) ? input.permission_suggestions.filter(isRecord) : [];
}

const DESTINATIONS = new Map([
  ["userSettings", "user settings (persists for all projects)"],
  ["projectSettings", "project settings (persists for this project, shared)"],
  ["localSettings", "local settings (persists for this project, local machine only)"],
  ["session", "this session only"],
  ["cliArg", "this session only (command line)"],
]);

function destinationText(destination) {
  if (typeof destination !== "string" || destination === "") return undefined;
  return DESTINATIONS.get(destination) ?? destination;
}

function onlyKeys(value, keys) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function ruleText(rule) {
  if (!isRecord(rule) || !onlyKeys(rule, ["toolName", "ruleContent"])) return undefined;
  if (typeof rule.toolName !== "string" || rule.toolName === "") return undefined;
  if (rule.ruleContent === undefined) return rule.toolName;
  if (typeof rule.ruleContent !== "string") return undefined;
  return `${rule.toolName}(${rule.ruleContent})`;
}

/// One permission suggestion as approver-readable text that keeps its destination
/// (persistence) and full rule or directory scope. Returns undefined for an
/// unknown shape so the caller does not offer a grant it cannot describe.
export function describePermissionSuggestion(suggestion) {
  if (!isRecord(suggestion) || typeof suggestion.type !== "string") return undefined;
  const destination = destinationText(suggestion.destination);
  if (destination === undefined) return undefined;
  if (suggestion.type === "addRules") {
    if (!onlyKeys(suggestion, ["type", "behavior", "destination", "rules"])) return undefined;
    if (!["allow", "deny", "ask"].includes(suggestion.behavior)) return undefined;
    if (!Array.isArray(suggestion.rules) || suggestion.rules.length === 0) return undefined;
    const rules = [];
    for (const rule of suggestion.rules) {
      const text = ruleText(rule);
      if (text === undefined) return undefined;
      rules.push(text);
    }
    return `${suggestion.behavior} ${rules.join(", ")} in ${destination}`;
  }
  if (suggestion.type === "removeRules") {
    if (!onlyKeys(suggestion, ["type", "behavior", "destination", "rules"])) return undefined;
    if (!["allow", "deny", "ask"].includes(suggestion.behavior)) return undefined;
    if (!Array.isArray(suggestion.rules) || suggestion.rules.length === 0) return undefined;
    const rules = [];
    for (const rule of suggestion.rules) {
      const text = ruleText(rule);
      if (text === undefined) return undefined;
      rules.push(text);
    }
    return `remove ${suggestion.behavior} rules ${rules.join(", ")} in ${destination}`;
  }
  if (suggestion.type === "setMode") {
    if (!onlyKeys(suggestion, ["type", "mode", "destination"])) return undefined;
    if (typeof suggestion.mode !== "string" || suggestion.mode === "") return undefined;
    return `set permission mode to ${suggestion.mode} in ${destination}`;
  }
  if (suggestion.type === "addDirectories" || suggestion.type === "removeDirectories") {
    if (!onlyKeys(suggestion, ["type", "destination", "directories"])) return undefined;
    if (!Array.isArray(suggestion.directories) || suggestion.directories.length === 0) return undefined;
    if (!suggestion.directories.every((dir) => typeof dir === "string" && dir !== "")) return undefined;
    const verb = suggestion.type === "addDirectories" ? "add" : "remove";
    return `${verb} directories ${suggestion.directories.join(", ")} in ${destination}`;
  }
  return undefined;
}

/// The full scope every allow-always suggestion grants, or undefined when any
/// suggestion cannot be rendered completely.
export function permissionAlwaysScope(suggestions) {
  if (!Array.isArray(suggestions) || suggestions.length === 0) return undefined;
  const parts = [];
  for (const suggestion of suggestions) {
    const text = describePermissionSuggestion(suggestion);
    if (text === undefined) return undefined;
    parts.push(text);
  }
  return parts.join("; ");
}

export function shouldPublishApproval(input) {
  if (!isRecord(input) || input.hook_event_name !== "PermissionRequest") return false;
  const tool = typeof input.tool_name === "string" ? input.tool_name : "";
  if (tool === "" || SKIP_TOOLS.has(tool)) return false;
  // In these modes Claude Code does not show an interactive permission dialog.
  return input.permission_mode !== "dontAsk" && input.permission_mode !== "bypassPermissions";
}

export function buildApprovalPrompt(input, id) {
  const suggestions = permissionSuggestions(input);
  const alwaysScope = permissionAlwaysScope(suggestions);
  return {
    kind: "approval",
    id,
    title: approvalTitle(input, alwaysScope),
    // Offer allow always only when the report states every granted scope.
    allow_always: alwaysScope !== undefined,
  };
}

export function buildSnapshot({
  instanceId,
  providerVersion,
  providerSessionId,
  writerPid,
  launchId,
  revision = 1,
  prompt = null,
}) {
  const snapshot = {
    schema_version: SCHEMA_VERSION,
    instance_id: instanceId,
    provider_version: providerVersion,
    provider_session_id: providerSessionId,
    writer_pid: writerPid,
  };
  if (launchId) snapshot.launch_id = launchId;
  snapshot.revision = revision;
  snapshot.status = "waiting";
  snapshot.reply_keys = prompt === null ? [] : [REPLY_KEY];
  snapshot.prompt = prompt;
  return snapshot;
}

/// Checks that a reply names this exact prompt and offered choice. The host
/// derives and checks the nonce; the provider checks the prompt fields the host
/// wrote into the reply.
export function validateReply(value, snapshot) {
  if (
    !isRecord(value) ||
    value.schema_version !== SCHEMA_VERSION ||
    value.instance_id !== snapshot.instance_id ||
    value.provider_session_id !== snapshot.provider_session_id ||
    value.writer_pid !== snapshot.writer_pid ||
    value.revision !== snapshot.revision ||
    value.prompt_id !== snapshot.prompt?.id ||
    typeof value.response_id !== "string" ||
    !UUID.test(value.response_id) ||
    !isRecord(value.response)
  ) {
    return false;
  }
  const response = value.response;
  if (snapshot.prompt?.kind !== "approval" || response.kind !== "approval") return false;
  const choice = response.choice;
  if (choice !== "allow" && choice !== "allow_always" && choice !== "deny") return false;
  return choice !== "allow_always" || snapshot.prompt.allow_always === true;
}

export function readReply(dir, uid, snapshot, sandboxed) {
  const file = path.join(dir, REPLY_NAME);
  let descriptor;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) return undefined;
    if (!sandboxed && stat.uid !== uid) return undefined;
    if ((stat.mode & 0o7777) !== 0o600) return undefined;
    const value = JSON.parse(readFileSync(descriptor, "utf8"));
    return validateReply(value, snapshot) ? value : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function encodeReport(dir, snapshot, { sandboxed, uid }) {
  const bytes = Buffer.from(JSON.stringify(snapshot), "utf8");
  if (bytes.length > MAX_REPORT_BYTES) throw new Error("integration report exceeds size limit");
  if (!ensureIntegrationDirectory({ root: path.dirname(dir), dir, sandboxed }, uid)) {
    throw new Error("integration directory is not private");
  }
  return {
    bytes,
    mode: sandboxed ? 0o644 : 0o600,
    target: path.join(dir, SNAPSHOT_NAME),
  };
}

function writeEncodedReport(dir, { bytes, mode, target }) {
  const temporary = path.join(dir, `.${SNAPSHOT_NAME}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let descriptor;
  try {
    descriptor = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    fchmodSync(descriptor, mode);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, target);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Nothing to close.
      }
    }
    try {
      unlinkSync(temporary);
    } catch {
      // Nothing to remove.
    }
    throw error;
  }
}

export function writeReport(dir, snapshot, options) {
  const encoded = encodeReport(dir, snapshot, options);
  // Hold the directory lock so a lifecycle hook cannot retire a report that
  // is being replaced by this publish or heartbeat rewrite.
  return withDirectoryLock(dir, () => writeEncodedReport(dir, encoded));
}

/// Heartbeat write for an existing owner. Ownership is re-checked inside the
/// lock so a stale heartbeat cannot overwrite a newer prompt or restore a
/// report that was retired. Returns false when ownership was lost.
export function writeOwnedReport(dir, snapshot, options) {
  const encoded = encodeReport(dir, snapshot, options);
  return withDirectoryLock(dir, () => {
    if (!ownsReport(dir, snapshot)) return false;
    writeEncodedReport(dir, encoded);
    return true;
  });
}

export function prepareApprovalReport(input, { env, instanceId, providerVersion, writerPid, promptId }) {
  if (!shouldPublishApproval(input)) return undefined;
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (sessionId === "" || sessionId.length > 128) return undefined;
  if (env.AOE_AGENT_BIN && env.AOE_AGENT_BIN !== "claude") return undefined;
  const prompt = buildApprovalPrompt(input, promptId ?? `perm-${randomUUID()}`);
  const snapshot = buildSnapshot({
    instanceId,
    providerVersion,
    providerSessionId: sessionId,
    writerPid,
    launchId: canonicalLaunchId(env[SESSION_SOURCE_ENV]),
    revision: 1,
    prompt,
  });
  // A prompt that cannot fit the report cannot be shown in full. Leave it to
  // Claude's native dialog instead of publishing a partial approval.
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_REPORT_BYTES) return undefined;
  return { snapshot, prompt, sessionId };
}

export function readPublishedReport(dir) {
  try {
    const value = JSON.parse(readFileSync(path.join(dir, SNAPSHOT_NAME), "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function ownsReport(dir, snapshot) {
  const value = readPublishedReport(dir);
  return (
    isRecord(value) &&
    value.instance_id === snapshot.instance_id &&
    value.provider_session_id === snapshot.provider_session_id &&
    value.writer_pid === snapshot.writer_pid &&
    value.revision === snapshot.revision &&
    value.prompt?.id === snapshot.prompt?.id
  );
}

export function removeReport(dir) {
  try {
    unlinkSync(path.join(dir, SNAPSHOT_NAME));
    return true;
  } catch {
    return false;
  }
}

export function removeOwnedReport(dir, snapshot) {
  return withDirectoryLock(dir, () => {
    if (!ownsReport(dir, snapshot)) return false;
    return removeReport(dir);
  });
}

export function removeReply(dir) {
  try {
    unlinkSync(path.join(dir, REPLY_NAME));
    return true;
  } catch {
    return false;
  }
}

function sameJsonValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right[index]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) => Object.prototype.hasOwnProperty.call(right, key) && sameJsonValue(left[key], right[key]),
      )
    );
  }
  return false;
}

/// Whether a transcript entry records Claude starting the tool call described by
/// `toolName` and `toolInput`. Claude writes this entry when the permission is
/// granted, before a long-running tool finishes.
export function isCallStartedFor(entry, toolName, toolInput) {
  return (
    isRecord(entry) &&
    entry.type === "call-started" &&
    entry.name === toolName &&
    sameJsonValue(entry.input, toolInput)
  );
}

/// Watches the transcript appended after the hook starts for Claude starting the
/// pending tool call. That happens as soon as a Yes in Claude's terminal dialog
/// is accepted, unlike PostToolUse which waits for the tool to finish.
export function createCallStartedWatcher(transcriptPath, toolName, toolInput) {
  if (typeof transcriptPath !== "string" || transcriptPath === "") {
    return { check: () => false };
  }
  let position;
  try {
    const stat = statSync(transcriptPath);
    if (!stat.isFile()) return { check: () => false };
    position = stat.size;
  } catch {
    return { check: () => false };
  }
  let pending = Buffer.alloc(0);
  return {
    check() {
      let size;
      try {
        const stat = statSync(transcriptPath);
        if (!stat.isFile()) return false;
        size = stat.size;
      } catch {
        return false;
      }
      if (size < position) {
        position = size;
        pending = Buffer.alloc(0);
      }
      if (size === position) return false;
      let descriptor;
      let chunk = Buffer.alloc(0);
      try {
        descriptor = openSync(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.size < position) return false;
        const end = Math.min(size, stat.size);
        const buffer = Buffer.alloc(end - position);
        let offset = 0;
        while (offset < buffer.length) {
          const count = readSync(descriptor, buffer, offset, buffer.length - offset, position + offset);
          if (count <= 0) break;
          offset += count;
        }
        chunk = buffer.subarray(0, offset);
        position += offset;
      } catch {
        return false;
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
      }
      const combined = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      for (let index = 0; index < combined.length; index += 1) {
        if (combined[index] !== 0x0a) continue;
        const line = combined.subarray(start, index).toString("utf8");
        start = index + 1;
        if (line.trim() === "") continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (isCallStartedFor(entry, toolName, toolInput)) return true;
      }
      pending = combined.subarray(start);
      return false;
    },
  };
}

export function permissionDecision(prompt, reply, toolInput, suggestions) {
  if (!isRecord(reply) || reply.kind !== "approval") return undefined;
  const choice = reply.choice;
  if (choice === "deny") {
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "Denied in Agent of Empires" },
      },
    };
  }
  if (choice !== "allow" && choice !== "allow_always") return undefined;
  if (choice === "allow_always") {
    if (prompt.allow_always !== true || permissionAlwaysScope(suggestions) === undefined) {
      return undefined;
    }
  }
  const decision = { behavior: "allow", updatedInput: isRecord(toolInput) ? toolInput : {} };
  if (choice === "allow_always") {
    const updates = (Array.isArray(suggestions) ? suggestions : []).filter(isRecord);
    if (updates.length > 0) decision.updatedPermissions = updates;
  }
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
}
