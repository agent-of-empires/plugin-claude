#!/usr/bin/env node
// Lifecycle cleanup for the PermissionRequest bridge. A Yes in Claude's own
// terminal dialog does not terminate the PermissionRequest hook, so these hooks
// retire the report once the tool call finishes, fails, the turn stops, or a new
// prompt arrives. The bridge also detects the terminal answer in the transcript;
// this script is the fallback for versions or environments where it cannot.

import { readFileSync } from "node:fs";
import {
  SESSION_SOURCE_ENV,
  approvalTitleMatches,
  ensureIntegrationDirectory,
  integrationPaths,
  isRecord,
  readPublishedReport,
  removeReport,
  resolveInstanceId,
  sessionBindingAllows,
  sessionIdLeaf,
  withDirectoryLock,
} from "./report.mjs";

function readHookInput() {
  try {
    const value = JSON.parse(readFileSync(0, "utf8"));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const SESSION_EVENTS = new Set([
  "Stop",
  "StopFailure",
  "UserPromptSubmit",
  "Interrupt",
  "SessionEnd",
]);

function main() {
  const input = readHookInput();
  if (!isRecord(input)) return;
  const env = process.env;
  if (env.AOE_AGENT_BIN && env.AOE_AGENT_BIN !== "claude") return;
  const instanceId = resolveInstanceId(env);
  if (!instanceId || typeof process.getuid !== "function") return;
  const uid = process.getuid();
  const paths = integrationPaths(env, uid, instanceId);
  if (!ensureIntegrationDirectory(paths, uid)) return;
  const sessionId = typeof input.session_id === "string" ? input.session_id : "";
  if (
    sessionId === "" ||
    !sessionBindingAllows(paths.dir, sessionIdLeaf(env[SESSION_SOURCE_ENV]), sessionId)
  ) {
    return;
  }
  const event = input.hook_event_name;
  if (event !== "PostToolUse" && event !== "PostToolUseFailure" && !SESSION_EVENTS.has(event)) {
    return;
  }
  // Hold the directory lock across validation and removal so a concurrent
  // publisher cannot replace the report between reading it and unlinking it:
  // retirement of a finished request can never remove a newer prompt's report.
  try {
    withDirectoryLock(paths.dir, () => {
      const report = readPublishedReport(paths.dir);
      if (!report || report.provider_session_id !== sessionId) return;
      if (event === "PostToolUse" || event === "PostToolUseFailure") {
        const prompt = isRecord(report.prompt) ? report.prompt : undefined;
        if (
          !prompt ||
          typeof input.tool_name !== "string" ||
          typeof prompt.title !== "string" ||
          !approvalTitleMatches(prompt.title, input.tool_name, input.tool_input)
        ) {
          return;
        }
      }
      removeReport(paths.dir);
    });
  } catch {
    // Lock timeout or I/O failure: leave the report for another lifecycle hook.
  }
}

main();
