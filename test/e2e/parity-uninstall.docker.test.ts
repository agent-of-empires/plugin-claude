import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approveHooks,
  type AoeSandbox,
  cleanupAoe,
  ensureAoe,
  install,
  launch,
  makeSandbox,
  readJson,
  seedUserSettings,
  type Settings,
  swap,
  teardownSandbox,
} from "./aoe";

let aoe = "";
beforeAll(async () => {
  aoe = await ensureAoe();
});
afterAll(() => cleanupAoe());

describe("`aoe uninstall` cleans up what the plugin declared", () => {
  let box: AoeSandbox;
  let settingsFile = "";
  let container = "";

  beforeAll(async () => {
    box = makeSandbox(aoe);
    settingsFile = path.join(box.home, ".claude-x/settings.json");
    seedUserSettings(settingsFile);
    install(box, (text) =>
      swap(text, 'settings_rel_path = ".claude/settings.json"', 'settings_rel_path = ".claude-x/settings.json"'),
    );
    approveHooks(box);
    await launch(box);
  });

  afterAll(() => {
    // `--rm` covers a finished run; this removes one a timeout left running.
    if (container) {
      const { error } = spawnSync("docker", ["rm", "--force", container], { timeout: 60_000 });
      if (error) console.warn(`docker rm ${container}: ${error.message}`);
    }
    if (box) teardownSandbox(box);
  });

  it("T43 uninstall removes the AoE hooks, the data dir and the run binary, and keeps the user's settings", () => {
    expect(fs.readFileSync(settingsFile, "utf8")).toContain("aoe-hooks");
    const stop = box.run(["serve", "--stop"]);
    expect(stop.status, `${stop.stdout}\n${stop.stderr}`).toBe(0);

    const binary = path.join(box.home, "aoe-to-uninstall");
    fs.copyFileSync(aoe, binary);
    const { uid, gid } = os.userInfo();
    container = `aoe-uninstall-${path.basename(box.home)}`;
    const uninstall = spawnSync(
      "docker",
      [
        ...["run", "--rm", "--init", "--name", container, "--network", "none", "--user", `${uid}:${gid}`],
        ...["-v", `${box.home}:${box.home}`, "-e", `HOME=${box.home}`],
        ...["ubuntu:24.04", binary, "uninstall", "-y"],
      ],
      { encoding: "utf8", timeout: 240_000 },
    );
    expect(uninstall.status, `${uninstall.stdout}\n${uninstall.stderr}`).toBe(0);

    const settings = readJson<Settings>(settingsFile);
    expect(JSON.stringify(settings)).not.toContain("aoe-hooks");
    expect(JSON.stringify(settings.hooks.Stop)).toContain("echo user-stop");
    expect(settings.theme).toBe("dark");
    expect(fs.existsSync(path.join(box.home, ".config/agent-of-empires"))).toBe(false);
    expect(fs.existsSync(binary)).toBe(false);
  });
});
