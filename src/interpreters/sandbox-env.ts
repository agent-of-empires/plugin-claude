// The sandbox env that core hands the adapter only through its `docker exec` argv:
// `-e KEY=VAL`, `-e KEY` (the value comes from the runner's env, which this proxy
// inherits) and `--env-file PATH` (core uses `/dev/fd/9`). A probe inside the
// container cannot see them, so the Claude store (and the `-w` that anchors a relative one) is resolved from the argv first.

import * as fs from "node:fs";
import { posix } from "node:path";

const CONFIG_DIR = "CLAUDE_CONFIG_DIR";
const HOME = "HOME";
const KEYS = [CONFIG_DIR, HOME];
const FD_PATH = /^\/dev\/fd\/(\d+)$/;
const MAX_ENV_FILE_BYTES = 1024 * 1024;

/**
 * The contents of an env file, or null when it cannot be read. An fd is read at an
 * explicit position, so the file offset it shares with the adapter does not move.
 */
export function readEnvFile(path: string): string | null {
  try {
    const fd = FD_PATH.exec(path)?.[1];
    if (fd === undefined) {
      return fs.readFileSync(path, "utf8");
    }
    const chunks: Buffer[] = [];
    let position = 0;
    for (;;) {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(Number(fd), buf, 0, buf.length, position);
      if (n === 0) {
        break;
      }
      chunks.push(buf.subarray(0, n));
      position += n;
      if (position > MAX_ENV_FILE_BYTES) {
        return null;
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    // A pipe (ESPIPE) or a closed fd: the in-container probe answers instead.
    return null;
  }
}

/**
 * The Claude store the adapter sees, from the exec's own args, or null when they do not
 * say (the in-container probe answers then). `CLAUDE_CONFIG_DIR` wins, resolved against
 * the exec's `-w` when relative; else `$HOME/.claude`. Scans the args before the
 * container id; the last setting wins, as in the runtime (env files first, then `-e`).
 */
export function claudeStoreFromArgs(
  args: string[],
  containerId: string,
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string | null = readEnvFile,
): string | null {
  const found: Record<string, string | undefined> = {};
  let workdir: string | undefined;
  const fromEnv = (entry: string) => {
    const eq = entry.indexOf("=");
    if (eq < 0) {
      // Only a name: the value is the runner's.
      if (KEYS.includes(entry) && env[entry] !== undefined) {
        found[entry] = env[entry];
      }
    } else if (KEYS.includes(entry.slice(0, eq))) {
      found[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  };
  // Docker applies every env file first, then the explicit -e values, whatever their order on the line.
  const envFiles: string[] = [];
  const envEntries: string[] = [];
  const fromFile = (path: string) => {
    for (const line of read(path)?.split("\n") ?? []) {
      // Like Docker's kvfile: leading whitespace is dropped, a bare key takes the runner's value, the value is kept as is.
      fromEnv(line.trimStart().replace(/\r$/, ""));
    }
  };
  for (let i = 0; i < args.length && args[i] !== containerId; i += 1) {
    const arg = args[i];
    if ((arg === "-e" || arg === "--env") && i + 1 < args.length) {
      i += 1;
      envEntries.push(args[i]);
    } else if ((arg === "-w" || arg === "--workdir") && i + 1 < args.length) {
      i += 1;
      workdir = args[i];
    } else if (arg.startsWith("--workdir=")) {
      workdir = arg.slice("--workdir=".length);
    } else if (arg === "--env-file" && i + 1 < args.length) {
      i += 1;
      envFiles.push(args[i]);
    } else if (arg.startsWith("--env-file=")) {
      envFiles.push(arg.slice("--env-file=".length));
    }
  }
  envFiles.forEach(fromFile);
  envEntries.forEach(fromEnv);
  // The shell's `${VAR:-default}` treats an empty value as unset too.
  const configDir = found[CONFIG_DIR];
  if (configDir) {
    if (posix.isAbsolute(configDir)) {
      return configDir;
    }
    return workdir && posix.isAbsolute(workdir) ? posix.resolve(workdir, configDir) : null;
  }
  const home = found[HOME];
  return home && posix.isAbsolute(home) ? posix.join(home, ".claude") : null;
}
