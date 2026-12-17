// Generate plugin-relative launchers (claude-worker, claude-proxy) under .aoe-build/node/bin that pin the
// build-time node binary, so Agent of Empires can launch them without the
// daemon's PATH deciding which node (or whether any) is found. Run as the last
// [[runtime.build]] step in aoe-plugin.toml.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

function shQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const root = process.cwd();
const node = process.execPath;
const launchers = {
  "claude-worker": ".aoe-build/dist/index.js",
  "claude-proxy": ".aoe-build/dist/proxy.js",
};

for (const [name, target] of Object.entries(launchers)) {
  const entrypoint = resolve(root, target);
  const out = resolve(root, ".aoe-build/node/bin", name);

  mkdirSync(dirname(out), { recursive: true });
  // `--` stops node from scanning the plugin's argv for `--env-file`. Node reads that file
  // at startup even after the script name; on macOS `/dev/fd/9` shares its offset with
  // fd 9, so the proxy's own node would drain the sandbox env file before docker does.
  writeFileSync(out, `#!/bin/sh\nexec ${shQuote(node)} -- ${shQuote(entrypoint)} "$@"\n`);
  chmodSync(out, 0o755);

  console.log(`wrote ${out}`);
}
