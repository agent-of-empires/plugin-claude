// An in-memory FileSource for the tailer tests.

import type { FileSource } from "../../src/interpreters/file-source";

export const STORE = "/store";

export class FakeFiles implements FileSource {
  readonly pollMs = 1000;
  readonly contents = new Map<string, Buffer>();
  readonly reads: Array<{ path: string; offset: number; length: number }> = [];
  readonly listeners = new Set<() => void>();
  readonly real = new Map<string, string>();
  watching = true;

  constructor(private readonly store = STORE) {}

  put(path: string, data: string | Buffer): void {
    this.contents.set(path, Buffer.from(data));
  }

  append(path: string, data: string): void {
    this.contents.set(path, Buffer.concat([this.contents.get(path) ?? Buffer.alloc(0), Buffer.from(data)]));
  }

  /** What the kernel watcher would do. */
  fire(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  storeRoot = () => Promise.resolve(this.store);

  find(dir: string, leaf: string): Promise<string | null> {
    const hit = [...this.contents.keys()].sort().find((p) => p.startsWith(`${dir}/`) && p.endsWith(`/${leaf}`) && p.slice(dir.length + 1).split("/").length === 2);
    return Promise.resolve(hit ?? null);
  }

  stat(path: string): Promise<number | null> {
    return Promise.resolve(this.contents.get(path)?.length ?? null);
  }

  read(path: string, offset: number, length: number): Promise<Buffer | null> {
    this.reads.push({ path, offset, length });
    const data = this.contents.get(path);
    return Promise.resolve(data ? data.subarray(offset, offset + length) : null);
  }

  realpath(path: string): Promise<string | null> {
    return Promise.resolve(this.real.get(path) ?? (this.exists(path) ? path : null));
  }

  private exists(path: string): boolean {
    return this.contents.has(path) || [...this.contents.keys()].some((p) => p.startsWith(`${path}/`));
  }

  watch = (_path: string, onChange: () => void): (() => void) => {
    if (!this.watching) {
      throw new Error("no watcher");
    }
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  };
}

/** Lets pending promise continuations and zero-delay timers run under fake timers. */
export async function settle(ms = 0): Promise<void> {
  const { vi } = await import("vitest");
  await vi.advanceTimersByTimeAsync(ms);
}
