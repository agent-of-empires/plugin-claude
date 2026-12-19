// Where the Claude store is read from: the host filesystem, or a sandbox container
// through `docker exec`. The tailers only need these few operations.

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, join } from "node:path";

export interface FileSource {
  /** Milliseconds between reads of a file that is not watched. */
  readonly pollMs: number;
  /** The Claude store (`CLAUDE_CONFIG_DIR` or `~/.claude`) as this source sees it. */
  storeRoot(): Promise<string>;
  /** The first `<dir>/*\/<leaf>` that is a file, or null. */
  find(dir: string, leaf: string): Promise<string | null>;
  /** The size of a file, or null when it does not exist. */
  stat(path: string): Promise<number | null>;
  /** Up to `length` bytes from `offset`, or null when the file does not exist. */
  read(path: string, offset: number, length: number): Promise<Buffer | null>;
  /** The canonical path, or null when it does not exist. */
  realpath(path: string): Promise<string | null>;
  /** Calls `onChange` when the file may have changed. Returns how to stop. Absent when watching is not possible. */
  watch?(path: string, onChange: () => void): () => void;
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

export function hostFileSource(storeRoot: string, ops: FsOps = nodeFs): FileSource {
  return {
    pollMs: 500,
    storeRoot: () => Promise.resolve(storeRoot),
    async find(dir, leaf) {
      const names = await orElse(ops.readdir(dir), []);
      for (const name of names.sort()) {
        const candidate = join(dir, name, leaf);
        const info = await orElse(ops.stat(candidate), null);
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

export type Runner = (argv: string[]) => Promise<{ code: number; stdout: Buffer }>;

const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BUFFER = 2 * 1024 * 1024;

export const execRunner: Runner = (argv) =>
  new Promise((resolve) => {
    execFile(argv[0], argv.slice(1), { encoding: "buffer", maxBuffer: EXEC_MAX_BUFFER, timeout: EXEC_TIMEOUT_MS }, (err, stdout) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ code, stdout });
    });
  });

/** `docker` or `podman` when the adapter wrapper is one of them, else `docker`. */
export function containerRuntime(adapterCommand: string): string {
  return ["docker", "podman"].includes(basename(adapterCommand)) ? adapterCommand : "docker";
}

const text = (buf: Buffer) => buf.toString("utf8").replace(/\n$/, "");

/** Reads the store inside a container with `<runtime> exec`. It cannot watch, so it polls. */
export function sandboxFileSource(opts: { runtime: string; containerId: string; run?: Runner }): FileSource {
  const run = opts.run ?? execRunner;
  const exec = (...cmd: string[]) => run([opts.runtime, "exec", opts.containerId, ...cmd]);
  let store: Promise<string> | null = null;
  return {
    pollMs: 1000,
    storeRoot() {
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
      const script = 'for d in "$1"/*/; do if [ -f "$d$2" ]; then printf %s "$d$2"; exit 0; fi; done; exit 1';
      const { code, stdout } = await exec("sh", "-c", script, "sh", dir, leaf);
      return code === 0 ? text(stdout) : null;
    },
    async stat(path) {
      const { code, stdout } = await exec("stat", "-c", "%s", "--", path);
      const size = Number.parseInt(text(stdout), 10);
      return code === 0 && Number.isFinite(size) ? size : null;
    },
    async read(path, offset, length) {
      const { code, stdout } = await exec("sh", "-c", 'tail -c +"$1" -- "$2" | head -c "$3"', "sh", String(offset + 1), path, String(length));
      return code === 0 ? stdout : null;
    },
    async realpath(path) {
      const { code, stdout } = await exec("realpath", "--", path);
      return code === 0 ? text(stdout) : null;
    },
  };
}
