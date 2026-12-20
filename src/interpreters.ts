import { claudeStoreRoot, hostFileSource, sandboxFileSource } from "./interpreters/file-source.js";
import { createClaudeLifecycle } from "./interpreters/claude-lifecycle.js";
import { LoadWindow, sniffLines } from "./interpreters/load-window.js";
import { claudeStoreFromArgs } from "./interpreters/sandbox-env.js";
import { Tracker, type TrackerOptions } from "./interpreters/tracker.js";
import type { LaunchConfig } from "./launch-config.js";
import type { Interpreter } from "./proxy-sdk/index.js";

// The Claude interpreters are off unless this is "1". Core still parses Claude's own
// `_meta` on a proxied stream and would emit every background task, wakeup and monitor
// a second time. Removing the flag, and registering the interpreters always, is a
// follow-up once core gates that parsing on `is_proxied()`.
const INTERPRETERS_ENV = "AOE_CLAUDE_INTERPRETERS";

export interface BuiltInterpreters {
  interpreters: Interpreter[];
  /** Stops the tailers, renewal timers and stdin listener. Call it when the session ends. */
  dispose(): void;
}

/**
 * `emit` is late-bound: the proxy that owns it is created after the interpreters,
 * and it is only called once a task runs.
 */
export function buildInterpreters(
  launch: LaunchConfig | null,
  { command, args, emit }: { command: string; args: string[]; emit: TrackerOptions["emit"] },
): BuiltInterpreters {
  if (process.env[INTERPRETERS_ENV] !== "1") {
    return { interpreters: [], dispose() {} };
  }
  // A sandbox launch's argv starts with the container runtime binary (docker, podman or container), which also runs the exec.
  const containerId = launch?.containerId || null;
  const files = containerId
    ? // Read the env args now: the adapter is not running yet, so the env file's fd is still unread.
      sandboxFileSource({ runtime: command, containerId, configDir: claudeStoreFromArgs(args, containerId) })
    : hostFileSource(claudeStoreRoot(process.env, process.cwd()));
  const tracker = new Tracker({ files, emit });
  // A session/load makes the adapter replay old tool calls, which must not start anything. This
  // listener runs before the proxy's own on the same stdin and changes nothing about the relay.
  const loadWindow = new LoadWindow();
  const sniff = sniffLines((line) => loadWindow.onClientLine(line));
  process.stdin.on("data", sniff);
  return {
    interpreters: [createClaudeLifecycle(tracker, Date.now, loadWindow)],
    dispose() {
      // The tailers and renewal timers stop with the session.
      tracker.dispose();
      // The listener left stdin flowing: a failed start never attaches the proxy's own, so nothing else lets the process exit.
      process.stdin.off("data", sniff);
      process.stdin.pause();
    },
  };
}
