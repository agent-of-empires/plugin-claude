// Where the Claude store is read from: the host filesystem, or a sandbox container
// through `docker exec`. The tailers only need these few operations.

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface FileSource {
  /** Milliseconds between reads of a file that is not watched. */
  readonly pollMs: number;
  /** The Claude store (`CLAUDE_CONFIG_DIR` or `~/.claude`) as this source sees it. */
  storeRoot(): Promise<string>;
  /** The first `<dir>/*\/<leaf>` that is a file, or null when there is none. Rejects when the lookup itself fails. */
  find(dir: string, leaf: string): Promise<string | null>;
  /** The size of a file, or null when it does not exist. Rejects when the lookup itself fails. */
  stat(path: string): Promise<number | null>;
  /** Up to `length` bytes from `offset`, or null when the file does not exist. */
  read(path: string, offset: number, length: number): Promise<Buffer | null>;
  /** The canonical path, or null when it does not exist. Rejects when the lookup itself fails. */
  realpath(path: string): Promise<string | null>;
  /** Calls `onChange` when the file may have changed. Returns how to stop. Absent when watching is not possible. */
  watch?(path: string, onChange: () => void): () => void;
  /** Gives up whatever is in flight. Nothing is read afterwards. */
  close?(): void;
}

export interface FsOps {
  open(path: string): Promise<{ read(buf: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>; close(): Promise<void> }>;
  stat(path: string): Promise<{ size: number; isFile(): boolean }>;
  readdir(path: string): Promise<string[]>;
  realpath(path: string): Promise<string>;
  watch(path: string, onChange: () => void): { close(): void };
}

const nodeFs: FsOps = {
  open: (path) => fsp.open(path, "r"),
  stat: (path) => fsp.stat(path),
  readdir: (path) => fsp.readdir(path),
  realpath: (path) => fsp.realpath(path),
  watch: (path, onChange) => {
    const watcher = fs.watch(path, () => onChange());
    // A watcher error (the file went away) must not crash the proxy: the poll covers it.
    watcher.on("error", () => undefined);
    return watcher;
  },
};

function missing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** Maps a missing file to `fallback` and rethrows anything else. */
async function orElse<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch (err) {
    if (missing(err)) {
      return fallback;
    }
    throw err;
  }
}

/** `CLAUDE_CONFIG_DIR` (a relative path is taken against `cwd`) or `~/.claude`, canonical when it exists. */
export function claudeStoreRoot(env: NodeJS.ProcessEnv, cwd: string): string {
  const dir = resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"));
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export function hostFileSource(storeRoot: string, ops: FsOps = nodeFs): FileSource {
  return {
    pollMs: 500,
    storeRoot: () => Promise.resolve(storeRoot),
    async find(dir, leaf) {
      const names = await orElse(ops.readdir(dir), []);
      for (const name of names.sort()) {
        const candidate = join(dir, name, leaf);
        // Like core's is_file(): any stat error on a candidate means "not here".
        const info = await ops.stat(candidate).catch(() => null);
        if (info?.isFile()) {
          return candidate;
        }
      }
      return null;
    },
    async stat(path) {
      return (await orElse(ops.stat(path), null))?.size ?? null;
    },
    async read(path, offset, length) {
      const handle = await orElse(ops.open(path), null);
      if (!handle) {
        return null;
      }
      try {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    },
    realpath: (path) => orElse(ops.realpath(path), null),
    watch(path, onChange) {
      const watcher = ops.watch(path, onChange);
      return () => watcher.close();
    },
  };
}

/** A runner that is given a signal kills what it started when the signal aborts. */
export type Runner = (argv: string[], signal?: AbortSignal) => Promise<{ code: number; stdout: Buffer }>;

const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BUFFER = 2 * 1024 * 1024;

/** Exec processes a sandbox source runs at once. */
export const MAX_CONCURRENT_EXECS = 4;

export const execRunner: Runner = (argv, signal) =>
  new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { encoding: "buffer", maxBuffer: EXEC_MAX_BUFFER, timeout: EXEC_TIMEOUT_MS, signal }, (err, stdout) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout });
    });
  });

/**
 * Shell prefix for the lookups: runs `probe` (which names `$1`) into `$out`, and exits `absentExit` with no
 * output only when the path is missing. Any other failure (a permission error) exits 1. Only the error
 * text at the end of the output counts, because the probe can also print the path, which can be named like the message.
 */
const orAbsent = (probe: string, absentExit: number) =>
  `out=$(LC_ALL=C ${probe} 2>&1) || { case $out in *": No such file or directory"|*": Not a directory") exit ${absentExit};; esac; exit 1; }; `;

/** Stats `$1` through links (as `find` and `read` do) into `$out`; a missing path exits 0 with no output. */
const STAT_OR_ABSENT = orAbsent('stat -L -c %s -- "$1"', 0);

/** Exit code of a `read` of a file that does not exist, apart from an empty read (exit 0, no output). */
const READ_ABSENT = 3;

const text = (buf: Buffer) => buf.toString("utf8").replace(/\n$/, "");

/** The output of a lookup command, which rejects when the command failed. */
async function lookup(result: Promise<{ code: number; stdout: Buffer }>): Promise<string> {
  const { code, stdout } = await result;
  if (code !== 0) {
    throw new Error(`container lookup failed (exit ${code})`);
  }
  return text(stdout);
}

/**
 * Reads the store inside a container with `<runtime> exec`. It cannot watch, so it polls.
 * A lookup script exits 0 with no output when the file is absent, so a non-zero exit
 * (a timeout, a runtime error) is a failed lookup and rejects. A `configDir` the exec's
 * env args set is used as the store without asking the container.
 */
export function sandboxFileSource(opts: { runtime: string; containerId: string; run?: Runner; configDir?: string | null }): FileSource {
  const run = opts.run ?? execRunner;
  const abort = new AbortController();
  const closedError = () => new Error("file source closed");
  let active = 0;
  const waiting: Array<() => void> = [];
  // At most MAX_CONCURRENT_EXECS run at once, first come first served. Closing rejects what is running and what is queued.
  const exec = async (...cmd: string[]) => {
    if (active >= MAX_CONCURRENT_EXECS) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      if (abort.signal.aborted) {
        throw closedError();
      }
      // The runner kills its process when the signal aborts, so awaiting it directly settles on close.
      const result = await run([opts.runtime, "exec", opts.containerId, ...cmd], abort.signal).catch((err: unknown) => {
        throw abort.signal.aborted ? closedError() : err;
      });
      if (abort.signal.aborted) {
        throw closedError();
      }
      return result;
    } finally {
      // The slot goes straight to the next in line.
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        active -= 1;
      }
    }
  };
  let store: Promise<string> | null = null;
  return {
    pollMs: 1000,
    close: () => abort.abort(),
    storeRoot() {
      if (opts.configDir) {
        return Promise.resolve(opts.configDir);
      }
      // A failed probe is not cached, so the next call tries again.
      store ??= exec("sh", "-c", 'printf %s "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"').then(({ code, stdout }) => {
        if (code !== 0 || text(stdout) === "") {
          throw new Error("cannot read the Claude store path in the container");
        }
        return text(stdout);
      });
      store.catch(() => (store = null));
      return store;
    },
    async find(dir, leaf) {
      // List the root first: an unreadable root would otherwise match nothing and look like "no transcript".
      // An individual candidate that cannot be read is skipped, like the host source does.
      const script = `${orAbsent('ls -- "$1"', 0)}for d in "$1"/*/; do if [ -f "$d$2" ]; then printf %s "$d$2"; exit 0; fi; done`;
      return (await lookup(exec("sh", "-c", script, "sh", dir, leaf))) || null;
    },
    async stat(path) {
      const out = await lookup(exec("sh", "-c", `${STAT_OR_ABSENT}printf %s "$out"`, "sh", path));
      if (out === "") {
        return null;
      }
      const size = Number.parseInt(out, 10);
      if (!Number.isFinite(size)) {
        throw new Error(`unexpected stat output for ${path}`);
      }
      return size;
    },
    async read(path, offset, length) {
      const script = `${orAbsent('stat -L -c %s -- "$1"', READ_ABSENT)}exec 3<"$1" || exit 1; tail -c +"$2" <&3 | head -c "$3"`;
      const { code, stdout } = await exec("sh", "-c", script, "sh", path, String(offset + 1), String(length));
      if (code === READ_ABSENT) {
        return null;
      }
      if (code !== 0) {
        throw new Error(`container read failed (exit ${code})`);
      }
      return stdout;
    },
    async realpath(path) {
      return (await lookup(exec("sh", "-c", `${STAT_OR_ABSENT}realpath -- "$1"`, "sh", path))) || null;
    },
  };
}
