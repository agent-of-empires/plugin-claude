/* global process */
// Fixture adapter for the claude-proxy tests: prints what it inherited, then exits.
//   AOE_PROXY_LAUNCH_CONFIG as received, and the contents of fd 9 plus its {dev, ino} (null when fd 9 is not open).
import { fstatSync, readFileSync } from "node:fs";

let fd9 = null;
try {
  fd9 = readFileSync(9, "utf8");
} catch {
  // fd 9 was not passed.
}
let fd9Stat = null;
try {
  const { dev, ino } = fstatSync(9);
  fd9Stat = { dev, ino };
} catch {
  // fd 9 is not open.
}
process.stdout.write(
  JSON.stringify({ launchConfig: process.env.AOE_PROXY_LAUNCH_CONFIG ?? null, args: process.argv.slice(2), fd9, fd9Stat }) + "\n",
);
