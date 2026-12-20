import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeStoreRoot, hostFileSource, execRunner, MAX_CONCURRENT_EXECS, sandboxFileSource, type FsOps, type Runner } from "../../src/interpreters/file-source";
import { FileTail } from "../../src/interpreters/file-tail";
import { settle } from "./fakes";

const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

/** A fake fs that counts open and close calls. */
function fakeFs(files: Record<string, string>) {
  const counts = { open: 0, close: 0 };
  const ops: FsOps = {
    open: async (path) => {
      if (!(path in files)) {
        throw enoent();
      }
      counts.open += 1;
      return {
        read: async (buf, offset, length, position) => {
          const bytes = Buffer.from(files[path]).subarray(position, position + length);
          bytes.copy(buf, offset);
          return { bytesRead: bytes.length };
        },
        close: async () => {
          counts.close += 1;
        },
      };
    },
    stat: async (path) => {
      if (!(path in files)) {
        throw enoent();
      }
      return { size: files[path].length, isFile: () => true };
    },
    readdir: async (path) => {
      const names = Object.keys(files)
        .filter((p) => p.startsWith(`${path}/`))
        .map((p) => p.slice(path.length + 1).split("/")[0]);
      if (names.length === 0) {
        throw enoent();
      }
      return [...new Set(names)];
    },
    realpath: async (path) => path,
    watch: () => ({ close: () => undefined }),
  };
  return { ops, counts };
}

describe("hostFileSource", () => {
  it("opens and closes once per read, also when the read fails", async () => {
    const { ops, counts } = fakeFs({ "/s/a.jsonl": "hello world" });
    const source = hostFileSource("/s", ops);
    expect((await source.read("/s/a.jsonl", 6, 100))?.toString()).toBe("world");
    expect(await source.read("/s/missing", 0, 10)).toBeNull();
    expect(counts).toEqual({ open: 1, close: 1 });
    const failing: FsOps = { ...ops, open: async () => ({ read: () => Promise.reject(new Error("EIO")), close: async () => void (counts.close += 1) }) };
    await expect(hostFileSource("/s", failing).read("/s/a.jsonl", 0, 1)).rejects.toThrow("EIO");
    expect(counts.close).toBe(2);
  });

  it("finds the first project directory holding the transcript", async () => {
    const { ops } = fakeFs({ "/s/projects/b/x.jsonl": "", "/s/projects/a/x.jsonl": "", "/s/projects/c/y.jsonl": "" });
    const source = hostFileSource("/s", ops);
    expect(await source.find("/s/projects", "x.jsonl")).toBe("/s/projects/a/x.jsonl");
    expect(await source.find("/s/projects", "z.jsonl")).toBeNull();
    expect(await source.find("/s/none", "x.jsonl")).toBeNull();
    expect(await source.stat("/s/projects/a/x.jsonl")).toBe(0);
    expect(await source.stat("/s/nope")).toBeNull();
  });
});

describe("hostFileSource lookup failures", () => {
  it("reject on EACCES instead of reporting the file absent", async () => {
    const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });
    const { ops } = fakeFs({ "/s/projects/a/x.jsonl": "" });
    const source = hostFileSource("/s", { ...ops, readdir: async () => Promise.reject(eacces()), stat: async () => Promise.reject(eacces()) });
    await expect(source.find("/s/projects", "x.jsonl")).rejects.toThrow("EACCES");
    await expect(source.stat("/s/projects/a/x.jsonl")).rejects.toThrow("EACCES");
  });
});

describe("hostFileSource find with an unreadable sibling", () => {
  const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });

  it("skips a candidate whose stat fails and finds the next one", async () => {
    const { ops } = fakeFs({ "/s/projects/a/x.jsonl": "", "/s/projects/b/x.jsonl": "" });
    const stat: FsOps["stat"] = (path) => (path === "/s/projects/a/x.jsonl" ? Promise.reject(eacces()) : ops.stat(path));
    expect(await hostFileSource("/s", { ...ops, stat }).find("/s/projects", "x.jsonl")).toBe("/s/projects/b/x.jsonl");
  });

  it("still rejects when the root listing fails", async () => {
    const { ops } = fakeFs({ "/s/projects/a/x.jsonl": "" });
    const source = hostFileSource("/s", { ...ops, readdir: () => Promise.reject(eacces()) });
    await expect(source.find("/s/projects", "x.jsonl")).rejects.toThrow("EACCES");
  });
});

describe("tail resources", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("leaves no file handle, watcher or timer behind (fake fs)", async () => {
    const { ops, counts } = fakeFs({ "/s/projects/p/sid.jsonl": '{"a":1}\n{"b":2}\n' });
    const files = hostFileSource("/s", ops);
    const lines: string[] = [];
    const tail = new FileTail({ files, resolve: () => files.find("/s/projects", "sid.jsonl"), onLine: (l) => void lines.push(l.toString()) });
    tail.start();
    await settle();
    await settle(30_000);
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(counts.open).toBeGreaterThan(0);
    tail.stop();
    expect(counts.open).toBe(counts.close);
  });

  it("leaves no active resource behind (real fs)", async () => {
    vi.useRealTimers();
    const dir = mkdtempSync(join(tmpdir(), "tail-"));
    const path = join(dir, "t.jsonl");
    writeFileSync(path, "one\ntwo\n");
    const watchers = () => process.getActiveResourcesInfo().filter((r) => r === "FSEventWrap").length;
    const before = watchers();
    const lines: string[] = [];
    const files = hostFileSource(dir);
    const tail = new FileTail({ files, resolve: async () => path, onLine: (l) => void lines.push(l.toString()) });
    tail.start();
    for (let i = 0; i < 100 && lines.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(lines).toEqual(["one", "two"]);
    expect(watchers()).toBe(before + 1);
    tail.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(watchers()).toBe(before);
  });

  it("canonicalizes through symlinks (real fs)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tail-"));
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "link"));
    const files = hostFileSource(dir);
    expect(await files.realpath(join(dir, "link"))).toBe(await files.realpath(join(dir, "real")));
    expect(await files.realpath(join(dir, "none"))).toBeNull();
  });
});

describe("sandboxFileSource", () => {
  function fake(answers: Record<string, { code?: number; stdout?: string }> = {}) {
    const calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv);
      const answer = answers[argv[3]] ?? {};
      return { code: answer.code ?? 0, stdout: Buffer.from(answer.stdout ?? "") };
    };
    return { calls, source: sandboxFileSource({ runtime: "podman", containerId: "c1", run }) };
  }

  it("runs every command as `<runtime> exec <container> ...`", async () => {
    const { calls, source } = fake({ sh: { stdout: "42\n" } });
    expect(await source.stat("/f")).toBe(42);
    expect(await source.realpath("/p")).toBe("42");
    expect(await source.find("/store/projects", "s.jsonl")).toBe("42");
    expect((await source.read("/f", 10, 5))?.toString()).toBe("42\n");
    for (const argv of calls) {
      expect(argv.slice(0, 3)).toEqual(["podman", "exec", "c1"]);
    }
    // The read is a 1-based tail from the offset, bounded by head; the path comes first for the shared stat probe.
    expect(calls[3].slice(-4)).toEqual(["sh", "/f", "11", "5"]);
  });

  it("maps an absent file to null (the lookup script exits 0 with no output)", async () => {
    const { source } = fake({ sh: { stdout: "" } });
    expect(await source.stat("/f")).toBeNull();
    expect(await source.realpath("/f")).toBeNull();
    expect(await source.find("/d", "l")).toBeNull();
  });

  it("rejects a failed lookup instead of reporting the file absent", async () => {
    const { source } = fake({ sh: { code: 1 } });
    await expect(source.stat("/f")).rejects.toThrow();
    await expect(source.realpath("/f")).rejects.toThrow();
    await expect(source.find("/d", "l")).rejects.toThrow();
    await expect(fake({ sh: { stdout: "not a number" } }).source.stat("/f")).rejects.toThrow();
  });

  describe("lookup scripts run by a real shell", () => {
    // The runner drops `<runtime> exec <container>` and runs the command here.
    const source = () => sandboxFileSource({ runtime: "docker", containerId: "c1", run: (argv, signal) => execRunner(argv.slice(3), signal) });
    const linux = process.platform === "linux";
    const unprivileged = typeof process.getuid === "function" && process.getuid() !== 0;

    it.skipIf(!linux)("maps a failed read of a missing file to null, not an empty buffer", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandbox-sh-"));
      writeFileSync(join(dir, "f"), "hello");
      expect((await source().read(join(dir, "f"), 1, 3))?.toString()).toBe("ell");
      expect(await source().read(join(dir, "missing"), 0, 3)).toBeNull();
    });

    it.skipIf(!linux || !unprivileged)("find reports a missing root as absent but rejects an unreadable one, and skips an unreadable candidate", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandbox-sh-"));
      mkdirSync(join(dir, "a"));
      mkdirSync(join(dir, "b"));
      writeFileSync(join(dir, "b", "t.jsonl"), "x");
      chmodSync(join(dir, "a"), 0o000);
      mkdirSync(join(dir, "root"));
      mkdirSync(join(dir, "root", "p"));
      writeFileSync(join(dir, "root", "p", "t.jsonl"), "x");
      chmodSync(join(dir, "root"), 0o000);
      try {
        expect(await source().find(join(dir, "nope"), "t.jsonl")).toBeNull();
        await expect(source().find(join(dir, "root"), "t.jsonl")).rejects.toThrow();
        expect(await source().find(dir, "t.jsonl")).toBe(`${join(dir, "b")}/t.jsonl`);
      } finally {
        chmodSync(join(dir, "a"), 0o700);
        chmodSync(join(dir, "root"), 0o700);
      }
    });

    it.skipIf(!linux || !unprivileged)("read rejects an unreadable file instead of reporting it missing", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandbox-sh-"));
      writeFileSync(join(dir, "f"), "hello");
      chmodSync(join(dir, "f"), 0o000);
      try {
        await expect(source().read(join(dir, "f"), 0, 3)).rejects.toThrow();
      } finally {
        chmodSync(join(dir, "f"), 0o600);
      }
    });

    it.skipIf(!linux)("stats the target of a symlink, as read opens it", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandbox-sh-"));
      writeFileSync(join(dir, "target-file-with-a-long-name"), "12345678");
      symlinkSync("target-file-with-a-long-name", join(dir, "link"));
      expect(await source().stat(join(dir, "link"))).toBe(8);
    });

    it.skipIf(!linux || !unprivileged)("rejects an unreadable path whose name looks like a missing-file error", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandbox-sh-"));
      const locked = join(dir, "x: No such file or directory");
      mkdirSync(locked);
      writeFileSync(join(locked, "f"), "x");
      chmodSync(locked, 0o000);
      try {
        await expect(source().stat(join(locked, "f"))).rejects.toThrow();
        await expect(source().realpath(join(locked, "f"))).rejects.toThrow();
      } finally {
        chmodSync(locked, 0o700);
      }
    });

    it.skipIf(!linux || !unprivileged)("reports a missing path as absent but rejects an unreadable one", async () => {
      const dir = mkdtempSync(join(tmpdir(), "sandbox-sh-"));
      mkdirSync(join(dir, "locked"));
      writeFileSync(join(dir, "locked", "f"), "x");
      chmodSync(join(dir, "locked"), 0o000);
      try {
        expect(await source().stat(join(dir, "nope"))).toBeNull();
        expect(await source().realpath(join(dir, "nope"))).toBeNull();
        await expect(source().stat(join(dir, "locked", "f"))).rejects.toThrow();
        await expect(source().realpath(join(dir, "locked", "f"))).rejects.toThrow();
      } finally {
        chmodSync(join(dir, "locked"), 0o700);
      }
    });
  });

  it("maps a read of a missing file to null and rejects any other failure", async () => {
    expect(await fake({ sh: { code: 3 } }).source.read("/f", 0, 1)).toBeNull();
    await expect(fake({ sh: { code: 1 } }).source.read("/f", 0, 1)).rejects.toThrow();
  });

  it("probes the store path once, and again after a failure", async () => {
    let fail = true;
    const calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv);
      return fail ? { code: 1, stdout: Buffer.alloc(0) } : { code: 0, stdout: Buffer.from("/home/u/.claude") };
    };
    const source = sandboxFileSource({ runtime: "docker", containerId: "c1", run });
    await expect(source.storeRoot()).rejects.toThrow();
    fail = false;
    expect(await source.storeRoot()).toBe("/home/u/.claude");
    expect(await source.storeRoot()).toBe("/home/u/.claude");
    expect(calls).toHaveLength(2);
    expect(calls[0].join(" ")).toContain("CLAUDE_CONFIG_DIR:-$HOME/.claude");
    expect(source.watch).toBeUndefined();
  });

  it("uses the store the exec's env args set, without probing the container", async () => {
    const calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv);
      return { code: 0, stdout: Buffer.from("/home/u/.claude") };
    };
    const source = sandboxFileSource({ runtime: "docker", containerId: "c1", run, configDir: "/cfg/claude" });
    expect(await source.storeRoot()).toBe("/cfg/claude");
    expect(calls).toEqual([]);
  });

  describe("bounded and abortable execs", () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    it("runs at most MAX_CONCURRENT_EXECS at once, in order, and finishes them all", async () => {
      const gates: Array<() => void> = [];
      let active = 0;
      let peak = 0;
      const started: string[] = [];
      const run: Runner = (argv) => {
        started.push(argv[argv.length - 1]);
        active += 1;
        peak = Math.max(peak, active);
        return new Promise((resolve) =>
          gates.push(() => {
            active -= 1;
            resolve({ code: 0, stdout: Buffer.from("1") });
          }),
        );
      };
      const source = sandboxFileSource({ runtime: "docker", containerId: "c1", run });
      const results = Array.from({ length: 10 }, (_, i) => source.stat(`/f${i}`));
      await flush();
      expect(started).toHaveLength(MAX_CONCURRENT_EXECS);
      while (gates.length > 0) {
        gates.shift()!();
        await flush();
      }
      expect(await Promise.all(results)).toEqual(Array(10).fill(1));
      expect(peak).toBe(MAX_CONCURRENT_EXECS);
      expect(started).toEqual(Array.from({ length: 10 }, (_, i) => `/f${i}`));
    });

    it("close rejects what is running and what is queued, and passes the runner a signal", async () => {
      const signals: Array<AbortSignal | undefined> = [];
      const run: Runner = (_argv, signal) => {
        signals.push(signal);
        // Never answers, until the signal aborts.
        return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      };
      const source = sandboxFileSource({ runtime: "docker", containerId: "c1", run });
      const pending = Array.from({ length: MAX_CONCURRENT_EXECS + 2 }, (_, i) => source.stat(`/f${i}`).catch((err: Error) => err));
      await flush();
      source.close!();
      const results = await Promise.all(pending);
      expect(results.every((r) => r instanceof Error)).toBe(true);
      expect(signals).toHaveLength(MAX_CONCURRENT_EXECS);
      expect(signals.every((s) => s?.aborted)).toBe(true);
      // Nothing runs afterwards.
      await expect(source.stat("/g")).rejects.toThrow();
      expect(signals).toHaveLength(MAX_CONCURRENT_EXECS);
    });
  });

  it("keeps no reference to a result and adds no listener to the signal per exec", async () => {
    const signals: AbortSignal[] = [];
    const run: Runner = async (_argv, signal) => {
      signals.push(signal!);
      return { code: 0, stdout: Buffer.alloc(1024 * 1024) };
    };
    const source = sandboxFileSource({ runtime: "docker", containerId: "c1", run });
    for (let i = 0; i < 50; i += 1) {
      await source.read("/f", 0, 1);
    }
    expect(getEventListeners(signals[0], "abort").length).toBeLessThanOrEqual(1);
  });

  it("execs through the given runtime binary, such as Apple's `container`", async () => {
    const calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv);
      return { code: 0, stdout: Buffer.from("/s") };
    };
    await sandboxFileSource({ runtime: "container", containerId: "c1", run }).storeRoot();
    expect(calls[0].slice(0, 3)).toEqual(["container", "exec", "c1"]);
  });
});

describe("claudeStoreRoot", () => {
  it("derives the Claude store from CLAUDE_CONFIG_DIR or HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    mkdirSync(join(home, ".claude"));
    const root = claudeStoreRoot({ HOME: home }, "/cwd");
    expect(root.endsWith("/.claude")).toBe(true);
    const custom = mkdtempSync(join(tmpdir(), "cfg-"));
    expect(claudeStoreRoot({ HOME: home, CLAUDE_CONFIG_DIR: custom }, "/cwd")).toBe(claudeStoreRoot({ CLAUDE_CONFIG_DIR: custom }, "/x"));
    expect(claudeStoreRoot({ CLAUDE_CONFIG_DIR: "rel/dir" }, "/work")).toBe("/work/rel/dir");
  });
});
