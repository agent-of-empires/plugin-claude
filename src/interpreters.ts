import type { LaunchConfig } from "./launch-config.js";
import type { Interpreter } from "./proxy-sdk/index.js";

// The seam for the interpreters (issues #9 to #11): none registered yet, so the stream is relayed unchanged.
export function buildInterpreters(_launch: LaunchConfig | null): Interpreter[] {
  return [];
}
