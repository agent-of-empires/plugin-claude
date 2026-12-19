// Follows a growing JSONL file: new complete lines only, in bounded chunks, with
// no file handle kept open between reads.

import type { FileSource } from "./file-source.js";

/** Coalesces the burst of writes one entry causes. */
export const WATCH_DEBOUNCE_MS = 50;
/** A watcher can drop events, so a watched file is also re-read this often. */
export const SAFETY_REREAD_MS = 30_000;
/** How often to look again for a file or directory that does not exist yet. */
export const NOT_FOUND_RETRY_MS = 2000;
export const READ_CHUNK_BYTES = 256 * 1024;
/** A live start reads only this much of the end of the file (core: `LIVE_LOOKBACK_BYTES`). */
export const LIVE_LOOKBACK_BYTES = 256 * 1024;
/** A single line longer than this is skipped, not buffered. */
export const MAX_LINE_BYTES = 16 * 1024 * 1024;

/** Thrown by `resolve` to stop following for good. */
export class Rejected extends Error {}

export interface FileTailOptions {
  files: FileSource;
  /** The file to follow, or null while it does not exist yet. Throw `Rejected` to give up. */
  resolve(): Promise<string | null>;
  /** One complete line. Return true to stop following. */
  onLine(line: Buffer): boolean | void;
  /** Start this many bytes before the end of the file, skipping the partial first line. Default: read from the start. */
  lookback?: number;
  /** After a scan that read something. */
  onScanned?(): void;
}

const EMPTY = Buffer.alloc(0);

export class FileTail {
  private path: string | null = null;
  /** The file the offset belongs to. A transient error keeps it; a different file or a vanished one starts over. */
  private attached: string | null = null;
  private unwatch: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private again = false;
  private stopped = false;
  private offset = 0;
  private carry = EMPTY;
  /** Inside a line that was too long to buffer. */
  private skipping = false;

  constructor(private readonly opts: FileTailOptions) {}

  /**
   * Reads from offset 0, or from `lookback` bytes before the end of the file, so
   * what was written before the start is seen too. The first read is deferred,
   * so a caller's own emissions come before any of the tail's.
   */
  start(): void {
    queueMicrotask(() => void this.poll());
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.drop();
  }

  private schedule(ms: number): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, ms);
    this.timer.unref();
  }

  private kick(): void {
    if (this.stopped) {
      return;
    }
    if (this.busy) {
      this.again = true;
    } else {
      this.schedule(WATCH_DEBOUNCE_MS);
    }
  }

  /** Forgets the watch, so the next poll looks for the file again. The offset stays: the lookback applies to the first attach only. */
  private drop(): void {
    this.unwatch?.();
    this.unwatch = null;
    this.path = null;
  }

  private async poll(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    let delay = this.opts.files.pollMs;
    try {
      do {
        this.again = false;
        if (!this.path) {
          const path = await this.opts.resolve();
          if (this.stopped) {
            return;
          }
          if (!path) {
            delay = NOT_FOUND_RETRY_MS;
            break;
          }
          if (path !== this.attached) {
            this.offset = 0;
            this.carry = EMPTY;
            this.skipping = false;
            if (this.opts.lookback !== undefined) {
              const size = (await this.opts.files.stat(path)) ?? 0;
              if (this.stopped) {
                return;
              }
              // Start one byte early, so the skipped first line is a partial one only
              // when that byte is not a newline: after a newline the next line is whole.
              const start = size - this.opts.lookback;
              this.offset = Math.max(0, start - 1);
              this.skipping = start > 1;
            }
            this.attached = path;
          }
          this.path = path;
          try {
            this.unwatch = this.opts.files.watch?.(path, () => this.kick()) ?? null;
          } catch {
            this.unwatch = null;
          }
        }
        await this.scan(this.path);
      } while (this.again && !this.stopped);
      if (this.unwatch) {
        delay = SAFETY_REREAD_MS;
      }
    } catch (err) {
      if (err instanceof Rejected) {
        this.stop();
      } else {
        this.drop();
        delay = NOT_FOUND_RETRY_MS;
      }
    } finally {
      this.busy = false;
    }
    if (!this.stopped) {
      this.schedule(delay);
    }
  }

  private async scan(path: string): Promise<void> {
    const { files } = this.opts;
    const size = await files.stat(path);
    if (size === null) {
      // The file is gone: whatever appears next is a new file.
      this.attached = null;
      this.drop();
      return;
    }
    if (size < this.offset) {
      // Truncated or rewritten under us: start over.
      this.offset = 0;
      this.carry = EMPTY;
      this.skipping = false;
    }
    const before = this.offset;
    try {
      while (this.offset < size && !this.stopped) {
        const chunk = await files.read(path, this.offset, READ_CHUNK_BYTES);
        if (!chunk || chunk.length === 0) {
          break;
        }
        this.offset += chunk.length;
        if (this.consume(chunk)) {
          this.stop();
          return;
        }
      }
    } finally {
      // Also after a failed read: the lines of the chunks before it were consumed.
      if (this.offset > before && !this.stopped) {
        this.opts.onScanned?.();
      }
    }
  }

  /** Splits a chunk into lines, carrying the partial one at its end. True once a line asked to stop. */
  private consume(chunk: Buffer): boolean {
    let rest = chunk;
    while (rest.length > 0) {
      const end = rest.indexOf(0x0a);
      if (end < 0) {
        if (!this.skipping) {
          if (this.carry.length + rest.length > MAX_LINE_BYTES) {
            this.carry = EMPTY;
            this.skipping = true;
          } else {
            this.carry = Buffer.concat([this.carry, rest]);
          }
        }
        return false;
      }
      const line = rest.subarray(0, end);
      rest = rest.subarray(end + 1);
      if (this.skipping) {
        this.skipping = false;
        this.carry = EMPTY;
        continue;
      }
      const whole = this.carry.length === 0 ? line : this.carry.length + line.length > MAX_LINE_BYTES ? null : Buffer.concat([this.carry, line]);
      this.carry = EMPTY;
      if (whole && this.opts.onLine(whole)) {
        return true;
      }
    }
    return false;
  }
}
