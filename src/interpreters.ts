import { claudeStoreRoot, hostFileSource, sandboxFileSource } from "./interpreters/file-source.js";
import { createClaudeLifecycle } from "./interpreters/claude-lifecycle.js";
import { createClaudeToolCalls } from "./interpreters/claude-tool-calls.js";
import { LoadWindow, sniffLines } from "./interpreters/load-window.js";
import { createRateLimit, TurnLimits } from "./interpreters/rate-limit.js";
import { createTurnError } from "./interpreters/turn-error.js";
import { claudeStoreFromArgs } from "./interpreters/sandbox-env.js";
import { Tracker, type TrackerOptions } from "./interpreters/tracker.js";
import type { LaunchConfig } from "./launch-config.js";
import type { Interpreter, Primitive, PromptErrorInterpreter } from "./proxy-sdk/index.js";

// "1" turns on every Claude interpreter. Without it only the primitives in DEFAULT_HANDLES are
// sent. Core skips its own parsing of a claimed primitive, so nothing doubles, but for the others
// core 1.31.0 shows less from the primitive than from its own parsing (issue #75).
const INTERPRETERS_ENV = "AOE_CLAUDE_INTERPRETERS";

/** The claims without the flag: what core shows the same from the primitive as from its own parsing. */
export const DEFAULT_HANDLES: readonly Primitive[] = ["ephemeral", "parent_tool_call", "memory_recall"];

/**
 * Every primitive the interpreters below emit, and nothing else: the proxy claims exactly this
 * set in its hello with the flag. Core drops the connection on an unclaimed primitive, and
 * skips its own parsing of a claimed one, so a claim the interpreters never send loses data.
 */
export const HANDLES: readonly Primitive[] = ["background_task", "workflow_run", "wakeup", "monitor", "rate_limit", "turn_error", "ephemeral", "parent_tool_call", "memory_recall"];

export interface BuiltInterpreters {
  interpreters: Interpreter[];
  promptErrorInterpreters: PromptErrorInterpreter[];
  /** The hello's `handles`: {@link HANDLES} with the flag, else {@link DEFAULT_HANDLES}. */
  handles: Primitive[];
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
    // No load window: core reads these fields on replayed calls too, and they start nothing.
    return { interpreters: [createClaudeToolCalls(undefined, false)], promptErrorInterpreters: [], handles: [...DEFAULT_HANDLES], dispose() {} };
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
  // The sniffer delivers a line only at LF: flush a final unterminated `session/load` at EOF.
  const flush = () => sniff(Buffer.from("\n"));
  process.stdin.on("end", flush);
  process.stdin.on("data", sniff);
  const limits = new TurnLimits(loadWindow);
  return {
    // The lifecycle interpreter runs first: it feeds the load window every agent frame.
    interpreters: [createClaudeLifecycle(tracker, Date.now, loadWindow), createRateLimit(limits), createClaudeToolCalls(loadWindow)],
    promptErrorInterpreters: [createTurnError(limits)],
    handles: [...HANDLES],
    dispose() {
      // The tailers and renewal timers stop with the session.
      tracker.dispose();
      // The listener left stdin flowing: a failed start never attaches the proxy's own, so nothing else lets the process exit.
      process.stdin.off("data", sniff);
      process.stdin.off("end", flush);
      process.stdin.pause();
    },
  };
}
