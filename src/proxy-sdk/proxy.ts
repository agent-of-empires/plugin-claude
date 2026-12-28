// Inline stdio ACP proxy: relays NDJSON between the worker (this process's
// stdin/stdout) and a spawned adapter, byte for byte, except for the proxy hello
// on the initialize result, the frames interpreters and leases emit, the
// `_meta.aoe` strip on adapter session/update frames, the interpreters' annotations on
// them and the request rewriter's changes to adapter requests.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { constants } from "node:os";
import { KeyGenerator, annotateFrame, buildFrame, hasRawValueKey, idKey, injectHello, isObject, parseBody, sessionUpdateOf, stripAdapterAoe, PRIMITIVE_SCHEMA_VERSION } from "./envelope.js";
import { LeaseManager } from "./leases.js";
import { LineSplitter, splitDelimiter } from "./lines.js";
import { TRACE_ENV, openTrace, type Trace } from "./trace.js";
import type { AoePrimitives, Emission, Frame, PromptFailure, ProxyOptions } from "./types.js";
import { FrameWriter } from "./writer.js";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const DEFAULT_KILL_GRACE_MS = 5000;
const HIGH_WATER_BYTES = 1024 * 1024;

/** Spawn stdio whose array index equals the fd number, so each passed fd keeps its number in the adapter. */
export function stdioFor(passFds: number[]): Array<"pipe" | "inherit" | "ignore" | number> {
  const stdio: Array<"pipe" | "inherit" | "ignore" | number> = ["pipe", "pipe", "inherit"];
  for (const fd of passFds) {
    if (!Number.isInteger(fd) || fd < 3) {
      throw new Error(`passFds entries must be integers >= 3, got ${String(fd)}`);
    }
    while (stdio.length < fd) {
      stdio.push("ignore");
    }
    stdio[fd] = fd;
  }
  return stdio;
}

/** Resolves when the promise settles or after `ms`, whichever comes first. */
function bounded(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    promise.then(done, done);
  });
}

/** Pauses a source while its sink holds too many queued bytes. */
function applyBackpressure(source: Readable, sink: FrameWriter, alive: () => boolean): void {
  if (sink.pending <= HIGH_WATER_BYTES || source.isPaused()) {
    return;
  }
  source.pause();
  void sink.flush().then(() => {
    if (alive()) {
      source.resume();
    }
  });
}

function parse(line: Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(splitDelimiter(line).body.toString("utf8"));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

function hasAoe(value: Record<string, unknown>): boolean {
  const update = sessionUpdateOf(value.params);
  return isObject(update) && isObject(update._meta) && "aoe" in update._meta;
}

export class Proxy {
  readonly leases = new LeaseManager((emission) => this.emit(emission));

  private readonly opts: ProxyOptions;
  private readonly keys = new KeyGenerator();
  private readonly pendingInitialize = new Set<string>();
  /** Client `session/prompt` request ids without a response, to their session id. */
  private readonly pendingPrompts = new Map<string, string>();
  private readonly input;
  private readonly output;
  private adapterCount = 0;
  /** Set while interpreters run: their emissions wait until the source line is written. */
  private held: Buffer[] | null = null;
  private sealed = false;
  private started = false;
  private closing = false;
  private failure: Error | null = null;
  private outWriter: FrameWriter | null = null;
  private fail: (err: Error) => void = () => undefined;

  constructor(opts: ProxyOptions) {
    // Core refuses this hello: only a `background_task` `ended` ends a claimed monitor.
    if (opts.handles?.includes("monitor") && !opts.handles.includes("background_task")) {
      throw new Error("handles: monitor needs background_task");
    }
    this.opts = opts;
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
  }

  /**
   * Queues a proxy-emitted `session/update`, anchored to the adapter frames
   * queued so far. Safe to call from any async source. During an interpreter run
   * the emission is held and queued after the source frame.
   */
  emit(emission: Emission): void {
    // Built now, so a bad emission throws before the source line is forwarded and
    // later changes to the caller's object do not reach the wire.
    const frame = buildFrame(emission, this.keys.next(), this.adapterCount);
    if (this.held) {
      this.held.push(frame);
    } else {
      this.writeToWorker(frame);
    }
  }

  /** Runs until the adapter exits. A proxy is single-use: a second call rejects. Resolves with its exit status once all output is flushed. */
  run(): Promise<number> {
    if (this.started) {
      return Promise.reject(new Error("run() already called"));
    }
    this.started = true;
    return new Promise<number>((resolve, reject) => {
      const tracePath = this.opts.tracePath ?? process.env[TRACE_ENV];
      let trace: Trace | null = null;
      try {
        trace = tracePath ? openTrace(tracePath) : null;
      } catch (err) {
        reject(err);
        return;
      }
      let child: ChildProcessByStdio<Writable, Readable, null>;
      try {
        child = spawn(this.opts.command, this.opts.args ?? [], {
          stdio: stdioFor(this.opts.passFds ?? []),
          env: this.opts.env,
          cwd: this.opts.cwd,
          shell: false,
        }) as ChildProcessByStdio<Writable, Readable, null>;
      } catch (err) {
        trace?.close();
        this.leases.dispose();
        reject(err);
        return;
      }
      const outWriter = new FrameWriter(this.output, trace ? (buf) => trace.agent(buf) : undefined);
      const childWriter = new FrameWriter(child.stdin, trace ? (buf) => trace.client(buf) : undefined);
      this.outWriter = outWriter;

      let childExited = false;
      let signaled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;
      const signalHandlers = SIGNALS.map((sig) => {
        const handler = () => {
          if (signaled) {
            return;
          }
          signaled = true;
          child.kill(sig);
          killTimer = setTimeout(() => child.kill("SIGKILL"), this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        };
        process.on(sig, handler);
        return [sig, handler] as const;
      });

      // The trace closes after both writers drain, since their queued buffers still
      // write to it. An undrainable output is given killGraceMs, then dropped.
      const graceMs = this.opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
      // One deadline for the whole shutdown, started by whichever step comes first.
      let deadline = 0;
      const remaining = () => {
        deadline ||= Date.now() + graceMs;
        return Math.max(0, deadline - Date.now());
      };
      let forceTimer: ReturnType<typeof setTimeout> | null = null;
      let forced = false;
      let epipeTimer: ReturnType<typeof setTimeout> | null = null;
      // Resolves true when queued output had to be dropped.
      const cleanup = async (): Promise<boolean> => {
        let dropped: boolean;
        try {
          for (const [sig, handler] of signalHandlers) {
            process.off(sig, handler);
          }
          if (killTimer) {
            clearTimeout(killTimer);
          }
          if (forceTimer) {
            clearTimeout(forceTimer);
          }
          if (epipeTimer) {
            clearTimeout(epipeTimer);
          }
          this.input.off("data", onClientData);
          this.input.off("end", onClientEnd);
          this.input.pause();
          // A relay paused by backpressure would otherwise keep its pipe open. (stdin is
          // destroyed below, once its writer has drained.)
          child.stdout.destroy();
        } finally {
          try {
            await bounded(Promise.allSettled([outWriter.flush(), childWriter.flush()]), remaining());
          } finally {
            // Whatever is still queued is dropped; it must not touch the streams or the trace.
            dropped = forced || outWriter.pending > 0;
            outWriter.abandon();
            childWriter.abandon();
            child.stdin.destroy();
            trace?.close();
          }
        }
        return dropped;
      };
      // The single end path: leases are disposed and run() always settles.
      const finish = async (outcome: { code: number } | { err: Error }) => {
        settled = true;
        this.closing = true;
        this.leases.dispose();
        let result = outcome;
        try {
          if ((await cleanup()) && "code" in result) {
            result = { err: new Error(`output abandoned after killGraceMs (${graceMs} ms): the worker did not drain it`) };
          }
        } catch (err) {
          if ("code" in result) {
            result = { err: err instanceof Error ? err : new Error(String(err)) };
          }
        }
        if ("err" in result) {
          reject(result.err);
        } else {
          resolve(result.code);
        }
      };
      this.fail = (err) => {
        if (settled) {
          return;
        }
        this.failure = err;
        child.kill("SIGKILL");
        void finish({ err });
      };

      const toChild = (buf: Buffer) => {
        childWriter.write(buf).catch((err: NodeJS.ErrnoException) => {
          if (childExited || settled) {
            return;
          }
          if (err.code !== "EPIPE") {
            this.fail(err);
          } else if (!epipeTimer) {
            // The adapter closed its stdin. If it is merely dying, its exit settles the
            // run; if it stays alive, it can no longer be served, so fail.
            epipeTimer = setTimeout(() => {
              if (!childExited) {
                this.fail(err);
              }
            }, graceMs);
          }
        });
      };

      const clientSplitter = new LineSplitter();
      const onClientData = (chunk: Buffer) => {
        for (const line of clientSplitter.push(chunk)) {
          this.trackRequest(line);
          toChild(line);
        }
        applyBackpressure(this.input, childWriter, () => !settled);
      };
      const onClientEnd = () => {
        const rest = clientSplitter.end();
        if (rest) {
          this.trackRequest(rest);
          toChild(rest);
        }
        childWriter.end().catch(() => undefined);
      };
      this.input.on("data", onClientData);
      this.input.on("end", onClientEnd);

      const agentSplitter = new LineSplitter();
      child.stdout.on("data", (chunk: Buffer) => {
        for (const line of agentSplitter.push(chunk)) {
          this.agentLine(line);
        }
        applyBackpressure(child.stdout, outWriter, () => !settled);
      });
      child.stdout.on("end", () => {
        const rest = agentSplitter.end();
        if (rest) {
          // Not a complete frame, but core's line reader still delivers it, so it is
          // stripped too. Emit nothing after it.
          const tail = parse(rest);
          let out = tail ? this.vet(rest, tail) : this.vetBatch(rest);
          if (out && tail && !("method" in tail) && !this.promptResponse(tail)) {
            out = null;
          }
          if (out && !this.failure) {
            this.writeToWorker(out);
          }
          this.sealed = true;
        }
      });

      const exitCode = (code: number | null, signal: NodeJS.Signals | null) =>
        code ?? 128 + (signal ? (constants.signals[signal] ?? 0) : 0);
      let shuttingDown = false;
      const shutdown = (code: number) => {
        if (shuttingDown || settled) {
          return;
        }
        shuttingDown = true;
        this.leases.dispose();
        this.closing = true;
        bounded(outWriter.close(), remaining())
          .then(() => {
            if (!settled) {
              void finish({ code });
            }
          })
          .catch((err: Error) => this.fail(err));
      };

      child.on("error", (err) => this.fail(err));
      // 'close' never fires while a paused stdout holds unread data, so the exit
      // also starts the shutdown deadline. When it expires the pipes are destroyed.
      child.on("exit", (code, signal) => {
        childExited = true;
        if (settled) {
          return;
        }
        forceTimer = setTimeout(() => {
          // Destroying the pipes loses whatever the splitter or the pipe still holds,
          // so unless stdout had already ended this counts as abandoned output.
          forced = !child.stdout.readableEnded;
          child.stdout.destroy();
          child.stdin.destroy();
          shutdown(exitCode(code, signal));
        }, remaining());
      });
      child.on("close", (code, signal) => {
        childExited = true;
        shutdown(exitCode(code, signal));
      });
    });
  }

  private writeToWorker(buf: Buffer): void {
    if (!this.outWriter) {
      throw new Error("proxy is not running");
    }
    if (this.sealed || this.failure || this.closing) {
      return;
    }
    this.outWriter.write(buf).catch((err: Error) => this.fail(err));
  }

  /** Strips adapter `_meta.aoe`. A throw (for example a too deeply nested value) fails the run; the unstripped line is never forwarded. */
  private strip(line: Buffer): Buffer {
    try {
      return stripAdapterAoe(line);
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
      return Buffer.alloc(0);
    }
  }

  /**
   * Validates one parsed adapter line and returns the bytes to forward, or null after failing the run (the
   * line is then never forwarded). Shared by complete lines and the unterminated last line so the checks
   * cannot diverge: a serde_json raw value key anywhere (see hasRawValueKey), a session/update whose update
   * is not an object, then the `_meta.aoe` strip.
   */
  private vet(line: Buffer, value: Record<string, unknown>): Buffer | null {
    if (hasRawValueKey(value)) {
      this.fail(new Error("adapter frame has a serde_json raw value key"));
      return null;
    }
    if (value.method !== "session/update") {
      return this.rewritten(line, value);
    }
    // Core's serde also decodes a sequence-form update, whose 4th element is `_meta`, and
    // the strip only reads an object update, so fail the run rather than forward it.
    if (this.hasNonObjectUpdate(value)) {
      return null;
    }
    // Adapter frames never carry proxy primitives: strip any `_meta.aoe` they forge.
    if (!hasAoe(value)) {
      return line;
    }
    const out = this.strip(line);
    return this.failure ? null : out;
  }

  /**
   * Returns the line with the request rewriter's changes, the line itself when there are none, or null after
   * failing the run. The whole line is re-serialized, so it is rewritten only when doing that to the
   * untouched request gives back the same bytes: a number beyond double precision (the id included) would
   * otherwise change. The rewriter gets its own parse: interpreters keep the adapter's frame.
   */
  private rewritten(line: Buffer, value: Record<string, unknown>): Buffer | null {
    const { rewriteRequest } = this.opts;
    if (!rewriteRequest || typeof value.method !== "string" || value.id == null) {
      return line;
    }
    const request = parse(line)!;
    try {
      if (!rewriteRequest(request, (aoe) => ({ ...aoe, v: PRIMITIVE_SCHEMA_VERSION, key: this.keys.next() }))) {
        return line;
      }
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
      return null;
    }
    const { body, delimiter } = splitDelimiter(line);
    try {
      if (!Buffer.from(JSON.stringify(parse(line))).equals(body)) {
        return line;
      }
      return Buffer.concat([Buffer.from(JSON.stringify(request)), delimiter]);
    } catch {
      // Too deeply nested to serialize: the annotation is optional, the request is not.
      return line;
    }
  }

  /** Fails the run and returns true when a session/update's update is neither an object nor null. */
  private hasNonObjectUpdate(value: Record<string, unknown>): boolean {
    const upd = sessionUpdateOf(value.params);
    if (upd === undefined || upd === null || isObject(upd)) {
      return false;
    }
    this.fail(new Error("adapter session/update update is not an object"));
    return true;
  }

  /**
   * Validates a top-level batch array like vet validates a single frame: a serde_json raw value key anywhere,
   * or a session/update element whose update is not an object, fails the run (null). Otherwise the elements
   * are stripped. Lines that are not JSON arrays pass through untouched.
   */
  private vetBatch(line: Buffer): Buffer | null {
    const parsed = parseBody(line);
    if (!parsed || !Array.isArray(parsed.value)) {
      return line;
    }
    if (hasRawValueKey(parsed.value)) {
      this.fail(new Error("adapter frame has a serde_json raw value key"));
      return null;
    }
    for (const item of parsed.value) {
      if (isObject(item) && item.method === "session/update" && this.hasNonObjectUpdate(item)) {
        return null;
      }
    }
    const out = this.strip(line);
    return this.failure ? null : out;
  }

  private trackRequest(line: Buffer): void {
    const value = parse(line);
    const key = value ? idKey(value.id) : null;
    if (!value || !key) {
      return;
    }
    if (value.method === "initialize") {
      this.pendingInitialize.add(key);
    } else if (value.method === "session/prompt" && this.opts.promptErrorInterpreters?.length) {
      const sessionId = isObject(value.params) ? value.params.sessionId : undefined;
      if (typeof sessionId === "string" && sessionId !== "") {
        this.pendingPrompts.set(key, sessionId);
      }
    }
  }

  /** Queues the prompt-error interpreters' frames ahead of the error response. False after failing the run. */
  private interpretPromptError(failure: PromptFailure): boolean {
    try {
      for (const interpret of this.opts.promptErrorInterpreters ?? []) {
        for (const emission of interpret(failure)) {
          this.emit(emission);
        }
      }
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)));
      return false;
    }
    return true;
  }

  /** Runs the prompt-error interpreters when `value` answers a pending session/prompt with an error. False after failing the run. */
  private promptResponse(value: Record<string, unknown>): boolean {
    const key = idKey(value.id);
    const sessionId = key ? this.pendingPrompts.get(key) : undefined;
    if (key && sessionId !== undefined) {
      this.pendingPrompts.delete(key);
      if (isObject(value.error)) {
        return this.interpretPromptError({ sessionId, requestId: value.id as string | number, error: value.error });
      }
    }
    return true;
  }

  /** Runs the interpreters, emitting what they return, and merges their annotations. */
  private interpret(frame: Frame): AoePrimitives {
    const merged: Record<string, unknown> = {};
    for (const interpret of this.opts.interpreters ?? []) {
      for (const item of interpret(frame)) {
        if (!("annotate" in item)) {
          this.emit(item);
          continue;
        }
        if (!isObject(item.annotate)) {
          throw new Error("annotate must be an object");
        }
        for (const [name, primitive] of Object.entries(item.annotate)) {
          if (primitive === undefined) {
            continue;
          }
          if (Object.hasOwn(merged, name)) {
            throw new Error(`annotate sets ${name} twice for one frame`);
          }
          merged[name] = primitive;
        }
      }
    }
    return merged;
  }

  private agentLine(line: Buffer): void {
    const value = parse(line);
    let out = line;
    // A session/update that takes no number must not anchor an emission, so no interpreter sees it.
    let uncounted = false;
    if (value) {
      const vetted = this.vet(line, value);
      if (!vetted) {
        return;
      }
      out = vetted;
      if (value.method === "session/update") {
        // Core counts only notifications that carry an update, so decide on the bytes it receives:
        // a rewritten line can differ from the original (`1e400` becomes `null`).
        let forwarded: Record<string, unknown> | null = value;
        if (out !== line) {
          forwarded = parse(out);
          if (!forwarded) {
            this.fail(new Error("stripped adapter session/update is not a JSON object"));
            return;
          }
        }
        if (forwarded.id == null && sessionUpdateOf(forwarded.params) !== undefined) {
          this.adapterCount += 1;
        } else {
          uncounted = true;
        }
      } else if (!("method" in value)) {
        const key = idKey(value.id);
        if (key && this.pendingInitialize.delete(key) && isObject(value.result) && !("error" in value)) {
          out = injectHello(line, this.opts.pluginId, this.opts.handles);
        }
        if (!this.promptResponse(value)) {
          return;
        }
      }
    }
    if (!value) {
      // Core's process runner drops a top-level array line without counting it, so the
      // elements are validated and stripped but not counted. Arrays never reach interpreters.
      const vetted = this.vetBatch(line);
      if (!vetted) {
        return;
      }
      out = vetted;
    }
    if (!value || uncounted) {
      this.writeToWorker(out);
      return;
    }
    // Interpreters run before the line is written because they can annotate it.
    const held: Buffer[] = [];
    try {
      this.held = held;
      const annotation = this.interpret({ value, raw: Buffer.from(splitDelimiter(line).body) });
      if (Object.keys(annotation).length > 0) {
        if (value.method !== "session/update") {
          throw new Error("only a counted adapter session/update can be annotated");
        }
        out = annotateFrame(out, annotation, this.keys.next());
      }
      this.held = null;
      this.writeToWorker(out);
      for (const frame of held) {
        this.writeToWorker(frame);
      }
    } catch (err) {
      this.held = null;
      this.fail(err instanceof Error ? err : new Error(String(err)));
    }
  }
}

export function createProxy(opts: ProxyOptions): Proxy {
  return new Proxy(opts);
}
