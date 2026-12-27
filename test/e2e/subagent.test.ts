// A subagent child session with claude-proxy between the daemon and a scripted adapter: the
// daemon links the child to its Agent card, and the dashboard (headless Chromium, Linux only)
// shows it running and then done. Run `npx playwright install chromium` first on Linux.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { type Browser, chromium, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type AoeSandbox, approveHooks, cleanupAoe, ensureAoe, install, makeSandbox, makeThrowawayHome, teardownSandbox } from "./aoe";

const adapterScript = path.resolve(import.meta.dirname, "../fixtures/subagent-adapter.mjs");
const noBrowser = process.platform !== "linux";

interface Event {
  SessionNotice?: { title: string; key?: string };
  SubagentUpdated?: { subagent: { session_id: string; parent_tool_call_id?: string; title?: string; stop_reason?: string } };
  ToolCallStarted?: { tool_call: { id: string; parent_tool_call_id?: string } };
  ToolCallCompleted?: { tool_call_id: string };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer().on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

let aoe = "";
beforeAll(async () => {
  aoe = await ensureAoe();
});
afterAll(() => cleanupAoe());

describe("a subagent behind claude-proxy", () => {
  let box: AoeSandbox;
  let work = "";
  let record = "";
  let release = "";
  let port = 0;
  let session = "";
  let browser: Browser | undefined;
  let page: Page | undefined;

  const ok = (args: string[]) => {
    const result = box.run(args);
    expect(result.status, `aoe ${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0);
    return result.stdout;
  };
  const history = () => box.run(["acp", "history", session, "--json"]);
  const dump = () => {
    const { stdout, stderr } = history();
    const recorded = fs.existsSync(record) ? fs.readFileSync(record, "utf8") : "(not written)";
    return `history:\n${stdout}\n${stderr}\nrecord:\n${recorded}`;
  };
  const events = (): Event[] =>
    history()
      .stdout.split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { event: Event }).event);
  const waitForEvents = async (what: string, done: (seen: Event[]) => boolean): Promise<Event[]> => {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const seen = events();
      if (done(seen)) return seen;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`timed out waiting for ${what}\n${dump()}`);
  };
  /** Run a page step; a failure carries the page text, the history and the record. */
  const onPage = async (step: (card: Locator) => Promise<void>) => {
    if (!page) throw new Error(`no page was opened\n${dump()}`);
    try {
      await step(page.locator('[data-testid="subagent-detail"][data-tool-id="toolu_agent_1"]').first());
    } catch (err) {
      const body = await page.locator("body").innerText();
      throw new Error(`${(err as Error).message}\npage:\n${body}\n${dump()}`, { cause: err });
    }
  };

  beforeAll(async () => {
    work = makeThrowawayHome();
    record = path.join(work, "record.json");
    release = path.join(work, "release");
    const adapters = path.join(work, "adapters");
    fs.mkdirSync(adapters);
    // The adapter's env is filtered, so its paths are written into the wrapper.
    fs.writeFileSync(
      path.join(adapters, "claude-agent-acp"),
      [
        "#!/bin/sh",
        `export SUBAGENT_RECORD_FILE=${quote(record)}`,
        `export SUBAGENT_RELEASE_FILE=${quote(release)}`,
        `exec ${quote(process.execPath)} ${quote(adapterScript)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    box = makeSandbox(aoe, { AOE_ACP_ADAPTERS_DIR: adapters });
    port = await freePort();
    // Started first: `plugin install` would otherwise autostart a daemon on the default port.
    ok(["serve", "--no-open", "--host", "127.0.0.1", "--port", String(port), "--no-auth", "--behind-proxy", "--allowed-host", "127.0.0.1"]);
    install(box);
    approveHooks(box);
    const project = fs.realpathSync(fs.mkdtempSync(path.join(box.home, "proj-")));
    const added = ok(["add", project, "--tool", "claude", "--structured-view", "-t", "Subagent", "--prompt", "delegate the read"]);
    session = /^\s*ID:\s+(\S+)/m.exec(added)?.[1] ?? "";
    expect(session, added).not.toBe("");
  });

  afterAll(async () => {
    let removed: ReturnType<AoeSandbox["run"]> | undefined;
    try {
      await browser?.close();
    } finally {
      // `box` is unset when setup threw before making it.
      // `serve --stop` leaves runners alive, so purge the session first.
      if (box && session) removed = box.run(["remove", session, "--purge", "--force"]);
      try {
        if (box) teardownSandbox(box);
      } finally {
        // Anything still naming the sandbox (a runner or proxy) after a failed purge.
        if (box) spawnSync("pkill", ["-KILL", "-f", box.home]);
        if (work) {
          spawnSync("pkill", ["-KILL", "-f", work]);
          fs.rmSync(work, { recursive: true, force: true });
        }
      }
    }
    if (removed) expect(removed.status, `${removed.stdout}\n${removed.stderr}`).toBe(0);
  });

  it("links the child session and its tool call to the Agent card", async () => {
    const seen = await waitForEvents("the child's completed Read", (all) =>
      all.some((event) => event.ToolCallCompleted?.tool_call_id === "child-read-1"),
    );
    const detail = dump();
    const { parent, clientCapabilities } = JSON.parse(fs.readFileSync(record, "utf8")) as {
      parent: string;
      clientCapabilities: { subagents?: unknown };
    };
    expect(parent, detail).toContain("/.aoe-build/dist/proxy.js");
    expect(clientCapabilities.subagents, detail).toBeDefined();
    const degraded = seen.filter((event) => event.SessionNotice?.title.includes("features unavailable"));
    expect(degraded, detail).toEqual([]);
    const child = seen.findLast((event) => event.SubagentUpdated?.subagent.session_id === "child-1")?.SubagentUpdated?.subagent;
    expect(child, detail).toMatchObject({ title: "Explore", parent_tool_call_id: "toolu_agent_1" });
    const read = seen.find((event) => event.ToolCallStarted?.tool_call.id === "child-read-1")?.ToolCallStarted?.tool_call;
    expect(read?.parent_tool_call_id, detail).toBe("toolu_agent_1");
  });

  it.skipIf(noBrowser)("shows the running child and its Read in the dashboard", async () => {
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/session/${encodeURIComponent(session)}`);
    await onPage(async (card) => {
      const header = card.locator("button[aria-expanded]").first();
      await header.filter({ hasText: "Explore" }).filter({ hasText: "running" }).waitFor();
      if ((await header.getAttribute("aria-expanded")) !== "true") await header.click();
      await card.locator('[data-activity-status="ok"]').filter({ hasText: "subagent-target.txt" }).waitFor();
    });
  });

  it("completes the card on the child's reply and records the idle child", async () => {
    fs.writeFileSync(release, "");
    await waitForEvents(
      "the completed Agent card and the idle child",
      (all) =>
        all.some((event) => event.ToolCallCompleted?.tool_call_id === "toolu_agent_1") &&
        all.some(
          (event) => event.SubagentUpdated?.subagent.session_id === "child-1" && event.SubagentUpdated.subagent.stop_reason === "end_turn",
        ),
    );
  });

  it.skipIf(noBrowser)("shows the child as done in the dashboard", async () => {
    await onPage(async (card) => {
      await card.locator("button[aria-expanded]").first().filter({ hasText: "done" }).waitFor();
    });
  });
});
