// The generated claude-proxy launcher against the pinned aoe binary: the stream it
// writes must pass `aoe acp lint-stream --require-hello`. Run `npm run build` first.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupAoe, ensureAoe } from "./aoe";

const root = path.resolve(import.meta.dirname, "../..");
const launcher = path.join(root, ".aoe-build/node/bin/claude-proxy");
const adapter = path.join(root, "test/proxy-sdk/fixtures/adapter.mjs");

function pluginId(): string {
  const match = /^id\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(root, "aoe-plugin.toml"), "utf8"));
  if (!match) throw new Error("aoe-plugin.toml has no id");
  return match[1];
}

describe("claude-proxy against the pinned aoe", () => {
  let aoe = "";
  let dir = "";

  beforeAll(async () => {
    if (!fs.existsSync(path.join(root, ".aoe-build/dist/proxy.js"))) {
      throw new Error("missing .aoe-build/dist/proxy.js: run `npm run build` first");
    }
    execFileSync(process.execPath, ["scripts/write-aoe-wrapper.mjs"], { cwd: root, stdio: "ignore" });
    aoe = await ensureAoe();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "proxy-hello-"));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    cleanupAoe();
  });

  it("writes a stream that passes lint-stream with the hello required", () => {
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } },
      { jsonrpc: "2.0", id: 2, method: "session/new", params: {} },
    ]
      .map((m) => JSON.stringify(m) + "\n")
      .join("");
    const proxy = spawnSync(launcher, [process.execPath, adapter, "acp"], { input, encoding: "utf8", timeout: 60_000 });
    expect(proxy.status, proxy.stderr).toBe(0);
    const stream = path.join(dir, "stream.ndjson");
    fs.writeFileSync(stream, proxy.stdout);

    const hello = JSON.parse(proxy.stdout.split("\n")[0]).result._meta.aoe.proxy;
    expect(hello.plugin_id).toBe(pluginId());

    const lint = spawnSync(aoe, ["acp", "lint-stream", stream, "--require-hello", "--json"], { encoding: "utf8", timeout: 60_000 });
    expect(lint.status, `${lint.stdout}\n${lint.stderr}`).toBe(0);
  });
});
