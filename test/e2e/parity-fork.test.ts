// Fork launch gate (T12, ported from core's fork_from_mismatched_tool_is_refused_at_launch):
// `aoe add --tool gemini --fork-from <claude parent>` creates the child, but starting it is
// refused, because a captured agent session id is agent specific. The refused start must not
// run the gemini stub and must not change the child's identity fields in sessions.json.
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AoeSandbox, cleanupAoe, ensureAoe, installMarkerStub, makeSandbox, stageSource, teardownSandbox } from "./aoe";

const PARENT_SESSION_ID = "11111111-2222-3333-4444-555555555555";
const IDENTITY_FIELDS = ["agent_session_id", "agent_session_binding", "resume_intent", "resume_binding", "active_execution"];

let aoe = "";
beforeAll(async () => {
  aoe = await ensureAoe();
});
afterAll(() => cleanupAoe());

describe("a fork into a different tool", () => {
  let box: AoeSandbox;
  let marker = "";
  let project = "";
  let before: Record<string, unknown> = {};

  // A fresh HOME has no default_profile, so core bootstraps a profile named `main` (the core
  // harness pins `default`); read whichever single profile dir holds a sessions.json.
  const sessions = () => {
    const profiles = path.join(box.home, ".config/agent-of-empires/profiles");
    const files = fs
      .readdirSync(profiles)
      .map((name) => path.join(profiles, name, "sessions.json"))
      .filter((file) => fs.existsSync(file));
    if (files.length !== 1) throw new Error(`expected one sessions.json under ${profiles}, found ${JSON.stringify(files)}`);
    return JSON.parse(fs.readFileSync(files[0], "utf8")) as Record<string, unknown>[];
  };
  const child = () => {
    const row = sessions().find((session) => session.title === "MismatchChild");
    if (!row) throw new Error("MismatchChild is not in sessions.json");
    return row;
  };
  const ok = (args: string[]) => {
    const result = box.run(args);
    expect(result.status, `aoe ${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0);
  };

  beforeAll(() => {
    box = makeSandbox(aoe);
    marker = installMarkerStub(box.home, "gemini");
    fs.mkdirSync(path.join(box.home, ".claude"), { recursive: true });
    project = fs.realpathSync(fs.mkdtempSync(path.join(box.home, "proj-")));
    ok(["add", project, "--tool", "claude", "-t", "Parent"]);
    // Linked before the install: core refuses it while the plugin declares no resume argv.
    ok(["session", "set-session-id", "Parent", PARENT_SESSION_ID]);
    ok(["plugin", "install", "--dev", "--yes", stageSource(box.home)]);
    ok(["hooks", "approve"]);
    ok(["add", project, "--tool", "gemini", "-t", "MismatchChild", "--fork-from", "Parent"]);
    before = child();
  });

  afterAll(() => {
    if (box) teardownSandbox(box);
  });

  it("T12 launching the forked child under another tool is refused and changes nothing", () => {
    const start = box.run(["session", "start", "MismatchChild"]);
    expect(start.status, `${start.stdout}\n${start.stderr}`).not.toBe(0);
    // The refusal must be the fork identity check, not an unrelated start failure such as the
    // cli_terminal_start capability check: the launch's "execution identity ... differs from this
    // launch" refusal (v1.30.0 and v1.31.0), or the "would launch agent ... parent session runs
    // agent" fork mismatch.
    expect(`${start.stdout}${start.stderr}`).toMatch(
      /execution identity, store or working directory differs from this launch|would launch agent '[^']+'.*parent\s+session runs agent/s,
    );
    expect(fs.existsSync(marker), "the gemini stub must not run").toBe(false);
    const after = child();
    for (const field of IDENTITY_FIELDS) expect(after[field], field).toEqual(before[field]);
  });
});
