// An in-memory FileSource for the tailer tests.

import { expect } from "vitest";
import type { FileSource } from "../../src/interpreters/file-source";
import { annotateFrame, buildFrame } from "../../src/proxy-sdk/envelope";
import type { Annotation, Emission } from "../../src/proxy-sdk/index";
import { envelope } from "../proxy-sdk/schema";

export const STORE = "/store";

export class FakeFiles implements FileSource {
  readonly pollMs = 1000;
  readonly contents = new Map<string, Buffer>();
  readonly reads: Array<{ path: string; offset: number; length: number }> = [];
  readonly listeners = new Set<() => void>();
  readonly real = new Map<string, string>();
  watching = true;
  close?: () => void;
  /** Lookups that fail instead of answering, as a failed `docker exec` or EACCES would. */
  failing = { storeRoot: false, find: false, stat: false };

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

  storeRoot = () => (this.failing.storeRoot ? Promise.reject(new Error("storeRoot failed")) : Promise.resolve(this.store));

  find(dir: string, leaf: string): Promise<string | null> {
    if (this.failing.find) {
      return Promise.reject(new Error("find failed"));
    }
    const hit = [...this.contents.keys()].sort().find((p) => p.startsWith(`${dir}/`) && p.endsWith(`/${leaf}`) && p.slice(dir.length + 1).split("/").length === 2);
    return Promise.resolve(hit ?? null);
  }

  stat(path: string): Promise<number | null> {
    if (this.failing.stat) {
      return Promise.reject(new Error("stat failed"));
    }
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

/** The transcript line Claude Code writes when a task ends. */
export const notification = (taskId: string, status: string, summary?: string, toolCallId = "toolu_1") =>
  JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolCallId}</tool-use-id>\n<status>${status}</status>\n${
      summary === undefined ? "" : `<summary>${summary}</summary>\n`
    }</task-notification>`,
  }) + "\n";

/** Lets pending promise continuations and zero-delay timers run under fake timers. */
export async function settle(ms = 0): Promise<void> {
  const { vi } = await import("vitest");
  await vi.advanceTimersByTimeAsync(ms);
}

/** Narrows interpreter results for the tests of interpreters that only emit. */
export function emissionsOf(items: Array<Emission | Annotation>): Emission[] {
  return items.map((item) => {
    if ("annotate" in item) {
      throw new Error("unexpected annotation");
    }
    return item;
  });
}

/** Every emission and annotation must pass the SDK's own checks and the published schema. Returns the framed `_meta.aoe`. */
export function expectValid(item: Emission | Annotation): Record<string, unknown> {
  const line =
    "annotate" in item
      ? annotateFrame(Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{}}}\n'), item.annotate, "k:1")
      : buildFrame(item, "k:1", 0);
  const aoe = JSON.parse(line.toString("utf8")).params.update._meta.aoe;
  expect(envelope(aoe), JSON.stringify(envelope.errors)).toBe(true);
  return aoe;
}
