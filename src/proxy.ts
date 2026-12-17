// claude-proxy: the ACP proxy entrypoint the host launches in front of the
// Claude adapter. Argv contract: `claude-proxy <adapter command> [adapter args...]`,
// with no `--` separator. It relays the adapter's ACP stream byte for byte and adds
// the proxy hello to the initialize result.

import { fstatSync } from "node:fs";
import { createProxy } from "./proxy-sdk/index.js";

const PLUGIN_ID = "agent-of-empires.claude";
const LAUNCH_CONFIG_ENV = "AOE_PROXY_LAUNCH_CONFIG";
const MAX_PASSED_FD = 15;

/** Every open fd from 3 up, so the sandbox env fd (9) reaches the adapter at its own number. */
function openFds(): number[] {
  const fds: number[] = [];
  for (let fd = 3; fd <= MAX_PASSED_FD; fd += 1) {
    try {
      fstatSync(fd);
      fds.push(fd);
    } catch {
      // Closed: nothing to pass.
    }
  }
  return fds;
}

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: claude-proxy <adapter command> [adapter args...]");
  process.exitCode = 2;
} else {
  const env = { ...process.env };
  delete env[LAUNCH_CONFIG_ENV];
  try {
    process.exitCode = await createProxy({
      pluginId: PLUGIN_ID,
      command,
      args,
      interpreters: [],
      env,
      passFds: openFds(),
    }).run();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
}
