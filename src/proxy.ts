#!/usr/bin/env node
// claude-proxy: the ACP proxy entrypoint the host launches in front of the
// Claude adapter. Argv contract: `claude-proxy <adapter command> [adapter args...]`,
// with no `--` separator. It relays the adapter's ACP stream byte for byte and adds
// the proxy hello to the initialize result.

import { createClaudeLifecycle } from "./interpreters/claude-lifecycle.js";
import { hostFileSource, sandboxFileSource } from "./interpreters/file-source.js";
import { claudeStoreRoot, readContainerId } from "./interpreters/launch-config.js";
import { Tracker } from "./interpreters/tracker.js";
import { sandboxFds } from "./proxy-fds.js";
import { createProxy, type Interpreter } from "./proxy-sdk/index.js";

const PLUGIN_ID = "agent-of-empires.claude";
const LAUNCH_CONFIG_ENV = "AOE_PROXY_LAUNCH_CONFIG";
// The Claude interpreters are off unless this is "1". Core still parses Claude's own
// `_meta` on a proxied stream and would emit every background task, wakeup and monitor
// a second time. Remove the flag, and register the interpreters always, once core gates
// that parsing on `is_proxied()` (tracked in plugin-claude issue #10).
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
  // The interpreters need the proxy's emit, which exists only after the proxy: they are added to this list below.
  const interpreters: Interpreter[] = [];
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
  let tracker: Tracker | null = null;
  if (interpretersOn) {
    const files = containerId
      ? sandboxFileSource({ runtime: command, containerId })
      : hostFileSource(claudeStoreRoot(process.env, process.cwd()));
    tracker = new Tracker({ files, emit: (emission) => proxy.emit(emission) });
    interpreters.push(createClaudeLifecycle(tracker));
  }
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
  }
}
