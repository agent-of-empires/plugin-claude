// The sandbox env that core hands the adapter only through its `docker exec` argv:
// `-e KEY=VAL`, `-e KEY` (the value comes from the runner's env, which this proxy
// inherits) and `--env-file PATH` (core uses `/dev/fd/9`). A probe inside the
// container cannot see them, so the Claude store is resolved from the argv first.

import * as fs from "node:fs";

const KEY = "CLAUDE_CONFIG_DIR";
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
 * `CLAUDE_CONFIG_DIR` as the exec's own env args set it, or null when they do not.
 * Scans the args before the container id; the last setting wins, as in the runtime.
 */
export function claudeConfigDirFromArgs(
  args: string[],
  containerId: string,
  env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string | null = readEnvFile,
): string | null {
  let found: string | undefined;
  const fromEnv = (entry: string) => {
    const eq = entry.indexOf("=");
    if (eq < 0) {
      // Only a name: the value is the runner's.
      if (entry === KEY && env[KEY] !== undefined) {
        found = env[KEY];
      }
    } else if (entry.slice(0, eq) === KEY) {
      found = entry.slice(eq + 1);
    }
  };
  const fromFile = (path: string) => {
    for (const line of read(path)?.split("\n") ?? []) {
      if (line.startsWith(`${KEY}=`)) {
        found = line.slice(KEY.length + 1).replace(/\r$/, "");
      }
    }
  };
  for (let i = 0; i < args.length && args[i] !== containerId; i += 1) {
    const arg = args[i];
    if ((arg === "-e" || arg === "--env") && i + 1 < args.length) {
      i += 1;
      fromEnv(args[i]);
    } else if (arg === "--env-file" && i + 1 < args.length) {
      i += 1;
      fromFile(args[i]);
    } else if (arg.startsWith("--env-file=")) {
      fromFile(arg.slice("--env-file=".length));
    }
  }
  // The shell's `${VAR:-default}` treats an empty value as unset too.
  return found || null;
}
