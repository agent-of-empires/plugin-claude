import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeStoreFromArgs, readEnvFile } from "../../src/interpreters/sandbox-env";

const head = ["exec", "-i", "-w", "/work"];

describe("claudeStoreFromArgs", () => {
  it("reads `-e KEY=VAL`", () => {
    expect(claudeStoreFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=/cfg", "c1", "adapter"], "c1", {})).toBe("/cfg");
  });

  it("takes a bare `-e KEY` from the runner env, and ignores it when the runner has none", () => {
    const args = [...head, "-e", "CLAUDE_CONFIG_DIR", "c1"];
    expect(claudeStoreFromArgs(args, "c1", { CLAUDE_CONFIG_DIR: "/from-env" })).toBe("/from-env");
    expect(claudeStoreFromArgs(args, "c1", {})).toBeNull();
  });

  it("reads the lines of an `--env-file`", () => {
    const dir = mkdtempSync(join(tmpdir(), "sandbox-env-"));
    const file = join(dir, "env");
    writeFileSync(file, "OTHER=1\nCLAUDE_CONFIG_DIR=/in-file\n");
    expect(claudeStoreFromArgs([...head, "--env-file", file, "c1"], "c1", {})).toBe("/in-file");
    expect(claudeStoreFromArgs([...head, `--env-file=${file}`, "c1"], "c1", {})).toBe("/in-file");
  });

  it("ignores an env file that cannot be read", () => {
    const args = [...head, "--env-file", "/dev/fd/999", "c1"];
    expect(claudeStoreFromArgs(args, "c1", {})).toBeNull();
    expect(claudeStoreFromArgs(args, "c1", {}, () => null)).toBeNull();
  });

  it("is null when nothing sets it, and an empty value counts as unset", () => {
    expect(claudeStoreFromArgs([...head, "-e", "OTHER=1", "c1"], "c1", {})).toBeNull();
    expect(claudeStoreFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=", "c1"], "c1", {})).toBeNull();
    expect(claudeStoreFromArgs([], "c1", {})).toBeNull();
  });

  it("the last setting wins, and the adapter's own args are not scanned", () => {
    expect(claudeStoreFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=/a", "-e", "CLAUDE_CONFIG_DIR=/b", "c1"], "c1", {})).toBe("/b");
    expect(claudeStoreFromArgs([...head, "c1", "adapter", "-e", "CLAUDE_CONFIG_DIR=/no"], "c1", {})).toBeNull();
  });
});

describe("claudeStoreFromArgs Docker rules", () => {
  const envFile = (content: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "sandbox-env-")), "env");
    writeFileSync(file, content);
    return file;
  };

  it("applies env files before explicit -e values, whatever their order", () => {
    const file = envFile("CLAUDE_CONFIG_DIR=/default\n");
    expect(claudeStoreFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=/override", "--env-file", file, "c1"], "c1", {})).toBe("/override");
    expect(claudeStoreFromArgs([...head, "--env-file", file, "-e", "CLAUDE_CONFIG_DIR=/override", "c1"], "c1", {})).toBe("/override");
  });

  it("reads a bare key and an indented key in an env file (a value is not trimmed, so a leading space makes it relative to -w)", () => {
    expect(claudeStoreFromArgs([...head, "--env-file", envFile("CLAUDE_CONFIG_DIR\n"), "c1"], "c1", { CLAUDE_CONFIG_DIR: "/from-env" })).toBe("/from-env");
    expect(claudeStoreFromArgs([...head, "--env-file", envFile("  \tCLAUDE_CONFIG_DIR= /spaced\r\n"), "c1"], "c1", {})).toBe("/work/ /spaced");
  });
});

describe("claudeStoreFromArgs HOME and workdir", () => {
  it("falls back to $HOME/.claude from `-e HOME=` or an env file", () => {
    expect(claudeStoreFromArgs([...head, "-e", "HOME=/h", "c1"], "c1", {})).toBe("/h/.claude");
    const file = join(mkdtempSync(join(tmpdir(), "sandbox-env-")), "env");
    writeFileSync(file, "HOME=/hf\n");
    expect(claudeStoreFromArgs([...head, "--env-file", file, "c1"], "c1", {})).toBe("/hf/.claude");
  });

  it("prefers CLAUDE_CONFIG_DIR over HOME", () => {
    expect(claudeStoreFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=/cfg", "-e", "HOME=/h", "c1"], "c1", {})).toBe("/cfg");
  });

  it("resolves a relative CLAUDE_CONFIG_DIR against -w, and is null without one", () => {
    expect(claudeStoreFromArgs([...head, "-e", "CLAUDE_CONFIG_DIR=rel/c", "c1"], "c1", {})).toBe("/work/rel/c");
    expect(claudeStoreFromArgs(["exec", "-e", "CLAUDE_CONFIG_DIR=rel", "-e", "HOME=/h", "c1"], "c1", {})).toBeNull();
  });

  it("ignores a relative HOME", () => {
    expect(claudeStoreFromArgs([...head, "-e", "HOME=h", "c1"], "c1", {})).toBeNull();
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
