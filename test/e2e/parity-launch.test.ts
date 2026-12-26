// Terminal launch parity (issue #5): the claude tool's launch, hooks and trust data are
// declared by this plugin, and the pinned aoe core turns them into a real `aoe add --launch`.
// A recording `claude` stub on PATH shows the argv the launch executed (ADR 0008: assert
// only through the generic declared-launch path, never on the tool name).
//
// Differentiator: core's bundled offline fallback (assets/agents/claude.toml) declares the
// same values as aoe-plugin.toml, so a green case alone would not prove the plugin drives
// it. A second HOME installs a staged copy of the manifest with three values changed
// (yolo flag, hooks file, trust file) and asserts the changed values, and not the
// fallback's, reach the launch. T10 does the same in its own HOME with the session-name
// flag (the stub's --help advertises both --name and --x-name). The disable then enable case below reuses the changed yolo flag to show the fallback returns.
//
// Rows left pending have no observable here: T11/T12 (resume and fork argv are not
// declarable at API 52), T18 (the Enter delay is a timing), T39 (recorded stores).
import fs from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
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
  type Trust,
} from "./aoe";

const root = path.resolve(import.meta.dirname, "../..");
const manifest = fs.readFileSync(path.join(root, "aoe-plugin.toml"), "utf8");

const YOLO_FLAG = "--dangerously-skip-permissions";

let aoe = "";
beforeAll(async () => {
  aoe = await ensureAoe();
});
afterAll(() => cleanupAoe());

interface Manifest {
  agent_integrations: { hooks: { events: { event: string }[] } }[];
}

describe("claude terminal launch from the plugin declaration", () => {
  let box: AoeSandbox;
  let settingsFile = "";
  let settingsBeforeApproval = "";
  let yolo: { project: string; argv: string[] };

  beforeAll(async () => {
    box = makeSandbox(aoe);
    settingsFile = path.join(box.home, ".claude/settings.json");

    // A user hook group and an unrelated key, seeded before the install so that the install
    // must keep them and the snapshot below shows anything the install itself wrote.
    seedUserSettings(settingsFile);
    install(box);

    // Launch before `aoe hooks approve`: core adds the session but refuses the launch (exit 0), so no stub runs. Assert the
    // refusal, otherwise an unrelated add failure would pass this case without testing the gate.
    fs.mkdirSync(path.join(box.home, "proj-unapproved"));
    const refused = box.run(["add", path.join(box.home, "proj-unapproved"), "--tool", "claude", "--terminal-view", "--launch"]);
    expect(`${refused.stdout}\n${refused.stderr}`).toMatch(/have not been approved/i);
    settingsBeforeApproval = fs.readFileSync(settingsFile, "utf8");

    approveHooks(box);
    yolo = await launch(box, ["--yolo"]);
  });

  afterAll(() => {
    if (box) teardownSandbox(box);
  });

  it("T2 --yolo adds the declared yolo flag", () => {
    expect(yolo.argv).toContain(YOLO_FLAG);
  });

  it("T36 the declared hook events merge into the settings and keep the user's own", () => {
    const settings = readJson<Settings>(settingsFile);
    expect(settings.theme).toBe("dark");
    const declared = (parse(manifest) as unknown as Manifest).agent_integrations[0].hooks.events.map((event) => event.event);
    expect(Object.keys(settings.hooks).sort()).toEqual([...new Set<string>(declared)].sort());
    for (const event of Object.keys(settings.hooks)) {
      expect(JSON.stringify(settings.hooks[event]), event).toContain("aoe-hooks");
    }
    expect(JSON.stringify(settings.hooks.Stop)).toContain("echo user-stop");
  });

  it("T37 the hooks land in the declared settings file under HOME", () => {
    expect(fs.readFileSync(settingsFile, "utf8")).toContain("aoe-hooks");
  });

  it("T40 the project is pre-trusted in the declared trust file", () => {
    const trust = readJson<Trust>(path.join(box.home, ".claude.json"));
    expect(trust.projects[yolo.project].hasTrustDialogAccepted).toBe(true);
  });

  it("T42 no hook is written until `aoe hooks approve`", () => {
    expect(settingsBeforeApproval).not.toContain("aoe-hooks");
    expect(fs.readFileSync(settingsFile, "utf8")).toContain("aoe-hooks");
  });
});

describe("a changed manifest value reaches the launch (the plugin, not core's fallback, drives it)", () => {
  let box: AoeSandbox;
  let launched: { project: string; argv: string[] };

  beforeAll(async () => {
    box = makeSandbox(aoe);
    const settingsFile = path.join(box.home, ".claude-x/settings.json");
    seedUserSettings(settingsFile);
    install(box, (text) =>
      swap(
        swap(
          swap(text, `flag = "${YOLO_FLAG}"`, 'flag = "--x-yolo"'),
          'settings_rel_path = ".claude/settings.json"',
          'settings_rel_path = ".claude-x/settings.json"',
        ),
        'file = ".claude.json"',
        'file = ".claude-x.json"',
      ),
    );
    approveHooks(box);
    launched = await launch(box, ["--yolo"]);
  });

  afterAll(() => {
    if (box) teardownSandbox(box);
  });

  it("T2 the declared yolo flag replaces the fallback's", () => {
    expect(launched.argv).toContain("--x-yolo");
    expect(launched.argv).not.toContain(YOLO_FLAG);
  });

  it("T37 the declared settings file replaces the fallback's", () => {
    expect(fs.readFileSync(path.join(box.home, ".claude-x/settings.json"), "utf8")).toContain("aoe-hooks");
    expect(fs.existsSync(path.join(box.home, ".claude/settings.json"))).toBe(false);
  });

  it("T40 the declared trust file replaces the fallback's", () => {
    const trust = readJson<Trust>(path.join(box.home, ".claude-x.json"));
    expect(trust.projects[launched.project].hasTrustDialogAccepted).toBe(true);
    expect(fs.existsSync(path.join(box.home, ".claude.json"))).toBe(false);
  });

  it("T44 agent_hooks = false removes the status hooks and keeps the identity and user hooks", async () => {
    const settingsFile = path.join(box.home, ".claude-x/settings.json");
    const hooks = () =>
      Object.entries(readJson<Settings>(settingsFile).hooks).flatMap(([event, groups]) =>
        groups.flatMap((group) => group.hooks.map(({ command }) => `${event}: ${command}`)),
      );
    expect(hooks()).toContainEqual(expect.stringMatching(/^Stop: .*aoe-hooks/));

    const config = path.join(box.home, ".config/agent-of-empires/config.toml");
    const text = fs
      .readFileSync(config, "utf8")
      .replace(/^agent_hooks\s*=.*\n/m, "")
      .replace("[session]\n", "[session]\nagent_hooks = false\n");
    expect(text).toContain("agent_hooks = false");
    fs.writeFileSync(config, text);
    await launch(box);

    const identity =
      `sh -c '[ -n "$AOE_INSTANCE_ID" ] || exit 0; [ -n "$AOE_HOOK_BIN" ] || exit 0; [ -x "$AOE_HOOK_BIN" ] || exit 0; ` +
      `"$AOE_HOOK_BIN" __extract-session-id --field session-id --agent claude 2>/dev/null; exit 0 # aoe-hooks'`;
    expect(hooks().sort()).toEqual([`SessionStart: ${identity}`, "Stop: echo user-stop", `UserPromptSubmit: ${identity}`]);
    expect(readJson<Settings>(settingsFile).theme).toBe("dark");
  });
});

describe("disabling the plugin restores core's bundled fallback", () => {
  let box: AoeSandbox;

  /** Run a plugin lifecycle command, re-approve hooks (the active declaration changes), launch with --yolo. */
  async function toggleAndLaunch(action: "disable" | "enable"): Promise<string[]> {
    const toggle = box.run(["plugin", action, "agent-of-empires.claude"]);
    expect(toggle.status, `${toggle.stdout}\n${toggle.stderr}`).toBe(0);
    const approve = box.run(["hooks", "approve"]);
    expect(approve.status, `${approve.stdout}\n${approve.stderr}`).toBe(0);
    return (await launch(box, ["--yolo"])).argv;
  }

  beforeAll(() => {
    box = makeSandbox(aoe);
    install(box, (text) => text.replace(`flag = "${YOLO_FLAG}"`, 'flag = "--x-yolo"'));
  });

  afterAll(() => {
    if (box) teardownSandbox(box);
  });

  it("T2 the plugin's yolo flag applies, then the fallback's after disable, then the plugin's after enable", async () => {
    const approve = box.run(["hooks", "approve"]);
    expect(approve.status, `${approve.stdout}\n${approve.stderr}`).toBe(0);
    const takeover = (await launch(box, ["--yolo"])).argv;
    expect(takeover).toContain("--x-yolo");
    expect(takeover).not.toContain(YOLO_FLAG);

    const fallback = await toggleAndLaunch("disable");
    expect(fallback).toContain(YOLO_FLAG);
    expect(fallback).not.toContain("--x-yolo");

    const again = await toggleAndLaunch("enable");
    expect(again).toContain("--x-yolo");
  });
});

describe("a typed title names the agent session through the declared flag", () => {
  let box: AoeSandbox;
  let argv: string[] = [];
  const title = "O'Brien's plan";

  beforeAll(async () => {
    box = makeSandbox(aoe);
    // makeSandbox seeds a [session] table; a second one would not parse, so extend it.
    const config = path.join(box.home, ".config/agent-of-empires/config.toml");
    fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace("[session]\n", "[session]\nname_agent_session = true\n"));
    expect(fs.readFileSync(config, "utf8")).toContain("name_agent_session = true");
    install(box, (text) => swap(text, 'session_name_flag = "--name"', 'session_name_flag = "--x-name"'));
    approveHooks(box);
    argv = (await launch(box, ["--title", title])).argv;
  });

  afterAll(() => {
    if (box) teardownSandbox(box);
  });

  it("T10 the declared name flag carries the typed title as one argument", () => {
    const at = argv.indexOf("--x-name");
    expect(at, `no --x-name in ${JSON.stringify(argv)}`).toBeGreaterThanOrEqual(0);
    expect(argv[at + 1], JSON.stringify(argv)).toBe(title);
    expect(argv).not.toContain("--name");
  });
});
