import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readLaunchConfig } from "../src/launch-config";

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "launch-config-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function configFile(name: string, content: unknown): NodeJS.ProcessEnv {
  const file = join(dir, name);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return { AOE_PROXY_LAUNCH_CONFIG: file };
}

describe("readLaunchConfig", () => {
  it("reads a valid file", () => {
    const env = configFile("valid.json", { version: 1, session_id: "s1", container_id: "c1", store_root: "/store" });
    expect(readLaunchConfig(env)).toEqual({ sessionId: "s1", containerId: "c1", storeRoot: "/store" });
  });

  it("accepts a null container_id", () => {
    const env = configFile("null-container.json", { version: 1, session_id: "s1", container_id: null, store_root: "/store" });
    expect(readLaunchConfig(env)).toEqual({ sessionId: "s1", containerId: null, storeRoot: "/store" });
  });

  it("returns null without a warning when the variable is missing", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readLaunchConfig({})).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns once and returns null on bad JSON", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readLaunchConfig(configFile("bad.json", "{not json"))).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns and returns null when the file is unreadable", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(readLaunchConfig({ AOE_PROXY_LAUNCH_CONFIG: join(dir, "absent.json") })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns and returns null when a field is missing", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = configFile("missing.json", { version: 1, session_id: "s1", container_id: null });
    expect(readLaunchConfig(env)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns and returns null on an unsupported version", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = configFile("v2.json", { version: 2, session_id: "s1", container_id: null, store_root: "/store" });
    expect(readLaunchConfig(env)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
