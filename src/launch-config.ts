import { readFileSync } from "node:fs";

export const LAUNCH_CONFIG_ENV = "AOE_PROXY_LAUNCH_CONFIG";

export interface LaunchConfig {
  storeRoot: string;
  containerId: string | null;
  sessionId: string;
}

// The host writes a JSON file (`{"version":1,"session_id","container_id"|null,"store_root"}`)
// and passes its path in AOE_PROXY_LAUNCH_CONFIG. A missing variable is normal (null);
// an unreadable or malformed file warns once on stderr and also yields null.
export function readLaunchConfig(env: NodeJS.ProcessEnv): LaunchConfig | null {
  const path = env[LAUNCH_CONFIG_ENV];
  if (!path) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null;
    if (raw?.version !== 1) {
      throw new Error(`unsupported version ${String(raw?.version)}`);
    }
    const { store_root: storeRoot, container_id: containerId, session_id: sessionId } = raw ?? {};
    if (typeof storeRoot !== "string" || typeof sessionId !== "string" || (containerId !== null && typeof containerId !== "string")) {
      throw new Error("missing or invalid store_root, container_id or session_id");
    }
    return { storeRoot, containerId, sessionId };
  } catch (err) {
    console.error(`claude-proxy: ignoring ${LAUNCH_CONFIG_ENV}: ${(err as Error).message}`);
    return null;
  }
}
