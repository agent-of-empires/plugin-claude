#!/usr/bin/env node
// Claude Code PermissionRequest hook: publish the pending approval as an
// AgentIntegrationSnapshot, refresh it while the prompt is pending, and answer
// it from the host's reply file in-process instead of by a keystroke.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  FALLBACK_PROVIDER_VERSION,
  HEARTBEAT_MS,
  POLL_MS,
  SESSION_SOURCE_ENV,
  ensureIntegrationDirectory,
  integrationPaths,
  isRecord,
  parseProviderVersion,
  permissionDecision,
  prepareApprovalReport,
  readReply,
  removeOwnedReport,
  removeReply,
  resolveInstanceId,
  sessionBindingAllows,
  sessionIdLeaf,
  shouldPublishApproval,
  writeReport,
} from "./report.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readHookInput() {
  try {
    const value = JSON.parse(readFileSync(0, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function providerVersion() {
  try {
    const output = execFileSync("claude", ["--version"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseProviderVersion(output) ?? FALLBACK_PROVIDER_VERSION;
  } catch {
    return FALLBACK_PROVIDER_VERSION;
  }
}

async function main() {
  const input = readHookInput();
  if (!isRecord(input) || !shouldPublishApproval(input)) return;
  const env = process.env;
  const instanceId = resolveInstanceId(env);
  if (!instanceId || typeof process.getuid !== "function") return;
  const uid = process.getuid();
  const paths = integrationPaths(env, uid, instanceId);
  if (!ensureIntegrationDirectory(paths, uid)) return;
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (sessionId === "" || !sessionBindingAllows(paths.dir, sessionIdLeaf(env[SESSION_SOURCE_ENV]), sessionId)) {
    return;
  }
  const report = prepareApprovalReport(input, {
    env,
    instanceId,
    providerVersion: providerVersion(),
    writerPid: process.pid,
    promptId: `perm-${randomUUID()}`,
  });
  if (!report) return;
  const { snapshot, prompt } = report;
  let finished = false;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    removeOwnedReport(paths.dir, snapshot);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      cleanup();
      process.exit(0);
    });
  }
  try {
    writeReport(paths.dir, snapshot, { sandboxed: paths.sandboxed, uid });
  } catch {
    return;
  }
  let lastWrite = Date.now();
  const parent = process.ppid;
  while (!finished) {
    const reply = readReply(paths.dir, uid, snapshot, paths.sandboxed);
    if (reply) {
      const output = permissionDecision(
        prompt,
        { kind: "approval", choice: reply.response.choice },
        input.tool_input,
        input.permission_suggestions,
      );
      if (output) {
        removeReply(paths.dir);
        cleanup();
        process.stdout.write(`${JSON.stringify(output)}\n`);
        return;
      }
    }
    if (Date.now() - lastWrite >= HEARTBEAT_MS) {
      try {
        writeReport(paths.dir, snapshot, { sandboxed: paths.sandboxed, uid });
        lastWrite = Date.now();
      } catch {
        cleanup();
        return;
      }
    }
    if (parent > 1) {
      try {
        process.kill(parent, 0);
      } catch {
        cleanup();
        return;
      }
    }
    await sleep(POLL_MS);
  }
}

await main();
