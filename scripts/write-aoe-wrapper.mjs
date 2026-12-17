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
  writeFileSync(out, `#!/bin/sh\nexec ${shQuote(node)} ${shQuote(entrypoint)} "$@"\n`);
  chmodSync(out, 0o755);

  console.log(`wrote ${out}`);
}
