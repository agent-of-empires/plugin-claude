// The host's launch config file and the Claude store path.

import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const LAUNCH_CONFIG_ENV = "AOE_PROXY_LAUNCH_CONFIG";

/**
 * The container id of a sandboxed launch, or null on the host or when the file
 * is missing or malformed. Only `container_id` is used: the file's `store_root`
 * is the AoE app dir, not the Claude store.
 */
export function readContainerId(env: NodeJS.ProcessEnv): string | null {
  const path = env[LAUNCH_CONFIG_ENV];
  if (!path) {
    return null;
  }
  try {
    const config: unknown = JSON.parse(readFileSync(path, "utf8"));
    const { version, container_id: id } = config as { version?: unknown; container_id?: unknown };
    return version === 1 && typeof id === "string" && id !== "" ? id : null;
  } catch {
    return null;
  }
}

/** `CLAUDE_CONFIG_DIR` (a relative path is taken against `cwd`) or `~/.claude`, canonical when it exists. */
export function claudeStoreRoot(env: NodeJS.ProcessEnv, cwd: string): string {
  const dir = resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"));
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}
