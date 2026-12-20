// Install smoke: the pinned aoe core accepts a `--dev` install of this checkout.
//
// The binary must be named `aoe`:
// the daemon identity check rejects the release asset name (see
// agent-of-empires/agent-of-empires#6113), so ensureAoe() renames it. The HOME
// must also be a short path (socket path limit). The plugin is installed from a
// staged copy because the host rejects symlinks (node_modules/.bin).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanAoeEnv, cleanupAoe, ensureAoe, makeThrowawayHome, stageSource } from "./aoe";

describe("aoe plugin install --dev", () => {
  let aoe = "";
  let home = "";

  const run = (args: string[]) =>
    spawnSync(aoe, args, {
      cwd: home,
      encoding: "utf8",
      // Throwaway HOME so the real config and daemon are never touched.
      env: { ...cleanAoeEnv(), HOME: home, XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_STATE_HOME: "" },
      timeout: 240_000,
    });

  beforeAll(async () => {
    aoe = await ensureAoe();
    home = makeThrowawayHome();
  });

  afterAll(() => {
    try {
      if (aoe && home) {
        // Stop the daemon the install may have started (needs the binary). A daemon that
        // will not stop fails the run instead of leaking into the next one.
        const stop = run(["serve", "--stop"]);
        expect(stop.status, `${stop.stdout}\n${stop.stderr}`).toBe(0);
      }
    } finally {
      if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      cleanupAoe();
    }
  });

  it("installs this checkout and lists it", () => {
    // Absolute path: the daemon resolves the source, not this process.
    const install = run(["plugin", "install", "--dev", "--yes", stageSource(home)]);
    expect(install.status, `${install.stdout}\n${install.stderr}`).toBe(0);

    const list = run(["plugin", "list"]);
    expect(list.status, `${list.stdout}\n${list.stderr}`).toBe(0);
    expect(list.stdout).toContain("agent-of-empires.claude");
  });
});
