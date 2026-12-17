// The manifest's proxy versions must match what the SDK stamps into the hello.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PRIMITIVE_SCHEMA_VERSION, PROTOCOL_VERSION } from "../src/proxy-sdk/envelope.js";

const MANIFEST = readFileSync(fileURLToPath(new URL("../aoe-plugin.toml", import.meta.url)), "utf8");

function proxyField(key: string): number {
  const table = /^\[agent_integrations\.acp\.proxy\]\n((?:(?!\[).*\n?)*)/m.exec(MANIFEST);
  const value = new RegExp(`^${key}\\s*=\\s*(\\d+)`, "m").exec(table?.[1] ?? "");
  if (!value) {
    throw new Error(`aoe-plugin.toml has no ${key} under [agent_integrations.acp.proxy]`);
  }
  return Number(value[1]);
}

describe("manifest proxy versions", () => {
  it("match the SDK constants", () => {
    expect(proxyField("protocol_version")).toBe(PROTOCOL_VERSION);
    expect(proxyField("primitive_schema_version")).toBe(PRIMITIVE_SCHEMA_VERSION);
  });
});
