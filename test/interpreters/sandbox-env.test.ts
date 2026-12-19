import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeConfigDirFromArgs, readEnvFile } from "../../src/interpreters/sandbox-env";

const head = ["exec", "-i", "-w", "/work"];

describe("claudeConfigDirFromArgs", () => {
  it("reads `-e KEY=VAL`", () => {
    expect(claudeConfigDirFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=/cfg", "c1", "adapter"], "c1", {})).toBe("/cfg");
  });

  it("takes a bare `-e KEY` from the runner env, and ignores it when the runner has none", () => {
    const args = [...head, "-e", "CLAUDE_CONFIG_DIR", "c1"];
    expect(claudeConfigDirFromArgs(args, "c1", { CLAUDE_CONFIG_DIR: "/from-env" })).toBe("/from-env");
    expect(claudeConfigDirFromArgs(args, "c1", {})).toBeNull();
  });

  it("reads the lines of an `--env-file`", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandbox-env-"));
    const file = join(dir, "env");
    writeFileSync(file, "OTHER=1\nCLAUDE_CONFIG_DIR=/in-file\n");
    expect(claudeConfigDirFromArgs([...head, "--env-file", file, "c1"], "c1", {})).toBe("/in-file");
    expect(claudeConfigDirFromArgs([...head, `--env-file=${file}`, "c1"], "c1", {})).toBe("/in-file");
  });

  it("ignores an env file that cannot be read", () => {
    const args = [...head, "--env-file", "/dev/fd/999", "c1"];
    expect(claudeConfigDirFromArgs(args, "c1", {})).toBeNull();
    expect(claudeConfigDirFromArgs(args, "c1", {}, () => null)).toBeNull();
  });

  it("is null when nothing sets it, and an empty value counts as unset", () => {
    expect(claudeConfigDirFromArgs([...head, "-e", "OTHER=1", "c1"], "c1", {})).toBeNull();
    expect(claudeConfigDirFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=", "c1"], "c1", {})).toBeNull();
    expect(claudeConfigDirFromArgs([], "c1", {})).toBeNull();
  });

  it("the last setting wins, and the adapter's own args are not scanned", () => {
    expect(claudeConfigDirFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=/a", "-e", "CLAUDE_CONFIG_DIR=/b", "c1"], "c1", {})).toBe("/b");
    expect(claudeConfigDirFromArgs([...head, "c1", "adapter", "-e", "CLAUDE_CONFIG_DIR=/no"], "c1", {})).toBeNull();
  });
});

describe("readEnvFile", () => {
  it("reads a regular file", () => {
    const file = join(mkdtempSync(join(tmpdir(), "sandbox-env-")), "env");
    writeFileSync(file, "A=1\n");
    expect(readEnvFile(file)).toBe("A=1\n");
  });

  it("returns null for an fd that is not open", () => {
    expect(readEnvFile("/dev/fd/999")).toBeNull();
  });
});
