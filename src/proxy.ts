#!/usr/bin/env node
// claude-proxy: the ACP proxy entrypoint the host launches in front of the
// Claude adapter. Argv contract: `claude-proxy <adapter command> [adapter args...]`,
// with no `--` separator. It relays the adapter's ACP stream byte for byte, adds the
// proxy hello to the initialize result and annotates the AskUserQuestion and
// ExitPlanMode requests.

import { rewriteClaudeRequest } from "./interpreters/claude-requests.js";
import { buildInterpreters } from "./interpreters.js";
import { LAUNCH_CONFIG_ENV, readLaunchConfig } from "./launch-config.js";
import { sandboxFds } from "./proxy-fds.js";
import { createProxy } from "./proxy-sdk/index.js";

const PLUGIN_ID = "agent-of-empires.claude";

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: claude-proxy <adapter command> [adapter args...]");
  process.exitCode = 2;
} else {
  const passFds = sandboxFds(args);
  const launch = readLaunchConfig(process.env);
  const env = { ...process.env };
  delete env[LAUNCH_CONFIG_ENV];
  // The interpreters emit through the proxy, which is built after them: `proxy` is only read once a task runs.
  const { interpreters, promptErrorInterpreters, handles, dispose } = buildInterpreters(launch, { command, args, emit: (emission) => proxy.emit(emission) });
  const proxy = createProxy({
    pluginId: PLUGIN_ID,
    command,
    args,
    interpreters,
    promptErrorInterpreters,
    handles,
    // Not behind the interpreters' flag: a rewritten request cannot give core a second event.
    rewriteRequest: rewriteClaudeRequest,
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
    dispose();
  }
  // A write the worker never reads stays pending after run() settles, and would
  // keep the process alive.
  process.exit();
}
