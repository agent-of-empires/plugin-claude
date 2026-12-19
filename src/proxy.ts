#!/usr/bin/env node
// claude-proxy: the ACP proxy entrypoint the host launches in front of the
// Claude adapter. Argv contract: `claude-proxy <adapter command> [adapter args...]`,
// with no `--` separator. It relays the adapter's ACP stream byte for byte and adds
// the proxy hello to the initialize result.

import { createClaudeLifecycle } from "./interpreters/claude-lifecycle.js";
import { hostFileSource, sandboxFileSource } from "./interpreters/file-source.js";
import { claudeStoreRoot, readContainerId } from "./interpreters/launch-config.js";
import { LoadWindow, sniffLines } from "./interpreters/load-window.js";
import { claudeConfigDirFromArgs } from "./interpreters/sandbox-env.js";
import { Tracker } from "./interpreters/tracker.js";
import { sandboxFds } from "./proxy-fds.js";
import { createProxy, type Interpreter } from "./proxy-sdk/index.js";

const PLUGIN_ID = "agent-of-empires.claude";
const LAUNCH_CONFIG_ENV = "AOE_PROXY_LAUNCH_CONFIG";
// The Claude interpreters are off unless this is "1". Core still parses Claude's own
// `_meta` on a proxied stream and would emit every background task, wakeup and monitor
// a second time. Removing the flag, and registering the interpreters always, is a
// follow-up once core gates that parsing on `is_proxied()`.
const INTERPRETERS_ENV = "AOE_CLAUDE_INTERPRETERS";

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: claude-proxy <adapter command> [adapter args...]");
  process.exitCode = 2;
} else {
  const passFds = sandboxFds(args);
  // Read the launch config before it is removed from the adapter's environment.
  const interpretersOn = process.env[INTERPRETERS_ENV] === "1";
  // A sandbox launch's argv starts with the container runtime binary (docker, podman or container), which also runs the exec.
  const containerId = interpretersOn ? readContainerId(process.env) : null;
  const env = { ...process.env };
  delete env[LAUNCH_CONFIG_ENV];
  // The tracker emits through the proxy, which is built after it: `proxy` is only read once a task runs.
  const interpreters: Interpreter[] = [];
  let tracker: Tracker | null = null;
  let sniff: ((chunk: Buffer) => void) | null = null;
  if (interpretersOn) {
    const files = containerId
      ? // Read the env args now: the adapter is not running yet, so the env file's fd is still unread.
        sandboxFileSource({ runtime: command, containerId, configDir: claudeConfigDirFromArgs(args, containerId) })
      : hostFileSource(claudeStoreRoot(process.env, process.cwd()));
    tracker = new Tracker({ files, emit: (emission) => proxy.emit(emission) });
    // A session/load makes the adapter replay old tool calls, which must not start anything. This
    // listener runs before the proxy's own on the same stdin and changes nothing about the relay.
    const loadWindow = new LoadWindow();
    sniff = sniffLines((line) => loadWindow.onClientLine(line));
    process.stdin.on("data", sniff);
    interpreters.push(createClaudeLifecycle(tracker, Date.now, loadWindow));
  }
  const proxy = createProxy({
    pluginId: PLUGIN_ID,
    command,
    args,
    interpreters,
    env,
    // The sandbox hands its env file over as fd 9 (`--env-file /dev/fd/9`): pass it
    // through at the same number, and only then. Node holds its own fds 3..10 on macOS.
    passFds,
  });
  try {
    process.exitCode = await proxy.run();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EBADF" && passFds.includes(9)) {
      console.error("claude-proxy: the adapter argv names --env-file /dev/fd/9 but fd 9 is not open, so it cannot be passed on");
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  } finally {
    // The tailers and renewal timers stop with the session.
    tracker?.dispose();
    if (sniff) {
      // The listener left stdin flowing: a failed start never attaches the proxy's own, so nothing else lets the process exit.
      process.stdin.off("data", sniff);
      process.stdin.pause();
    }
  }
}
