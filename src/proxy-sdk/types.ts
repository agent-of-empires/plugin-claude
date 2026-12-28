// Public types of the ACP proxy SDK.

import type { Readable, Writable } from "node:stream";

export type LeaseKind = "busy" | "task" | "compaction";
export type LeaseVerb = "acquire" | "renew" | "release";

interface LeaseBase {
  id: string;
  kind: LeaseKind;
}

/** acquire and renew need a ttl; release must omit it. */
export type LeaseOp =
  | (LeaseBase & { op: "acquire" | "renew"; ttl_ms: number })
  | (LeaseBase & { op: "release"; ttl_ms?: undefined });

export type RunState = "started" | "ended";
export type TaskOutcome = "completed" | "failed" | "stopped" | "killed";

interface BackgroundTaskBase {
  id: string;
  status?: TaskOutcome | null;
  exit_code?: number | null;
}

/** `started` holds a task lease for `ttl_ms`; `ended` releases it, takes no `ttl_ms` and may carry the outcome. */
export type BackgroundTask =
  | (BackgroundTaskBase & { state: "started"; ttl_ms: number })
  | (BackgroundTaskBase & { state: "ended"; ttl_ms?: null });

export interface RunProgress {
  label?: string | null;
  completed?: number | null;
  total?: number | null;
}

interface WorkflowRunBase {
  id: string;
  progress?: RunProgress | null;
}

/** Same lease rules as {@link BackgroundTask}. */
export type WorkflowRun =
  | (WorkflowRunBase & { state: "started"; ttl_ms: number })
  | (WorkflowRunBase & { state: "ended"; ttl_ms?: null });

/** `at` is an absolute RFC 3339 time. */
export interface Wakeup {
  at: string;
  reason?: string | null;
}

export interface Monitor {
  description?: string | null;
}

export type RateLimitStatus = "allowed" | "warning" | "rejected";
export type OverageStatus = "allowed" | "rejected";

/**
 * One quota window's state. A `rejected` window with a future `resets_at` (RFC 3339) and no
 * `overage: "allowed"` parks the turn until the latest reset; any other report drops the window.
 * Windows are kept apart by `window` (at most 64 characters).
 */
export interface RateLimit {
  status: RateLimitStatus;
  resets_at?: string | null;
  window?: string | null;
  overage?: OverageStatus | null;
}

export type TurnErrorKind = "rate_limit" | "billing" | "auth_required" | "overloaded" | "server_error" | "other";

/** Why the current turn is about to fail: send it before the `session/prompt` error response it explains. */
export interface TurnError {
  kind: TurnErrorKind;
  message?: string | null;
}

/** A primitive a proxy claims in its hello's `handles`: core then skips its own parsing of that data. */
export type Primitive =
  | "parent_tool_call"
  | "memory_recall"
  | "ephemeral"
  | "wakeup"
  | "monitor"
  | "background_task"
  | "workflow_run"
  | "rate_limit"
  | "turn_error";

/** The `_meta.aoe` primitives an interpreter may set. The SDK adds v, key and after_adapter_sequence. */
export interface AoePrimitives {
  parent_tool_call?: string;
  ephemeral?: boolean;
  memory_recall?: { mode: string; paths?: string[]; synthesized_text?: string | null };
  plan_proposal?: { markdown: string };
  tool_presentation?: { icon?: string | null; label?: string | null; primary?: string | null; chips?: string[] };
  option_preview?: { option_id: string; markdown: string };
  lease?: LeaseOp;
  /** The four lifecycle primitives (background_task, workflow_run, wakeup, monitor) are forbidden with `ephemeral: true`. */
  background_task?: BackgroundTask;
  workflow_run?: WorkflowRun;
  wakeup?: Wakeup;
  monitor?: Monitor;
  /** Schema v4. Read on any update kind, also on an `ephemeral: true` frame. */
  rate_limit?: RateLimit;
  turn_error?: TurnError;
}

/** A frame the proxy emits itself, as a `session/update`. */
export interface Emission {
  sessionId: string;
  /** The ACP update body, for example `{sessionUpdate: "tool_call", ...}`. */
  update: Record<string, unknown>;
  aoe: AoePrimitives;
}

/** An agent-to-client line. `raw` is the line without its delimiter, as a copy. */
export interface Frame {
  value: Record<string, unknown>;
  raw: Buffer;
}

/** Primitives to put on the source frame itself instead of emitting a second one. Only a counted `session/update` with an update object takes them: a null update fails the run. */
export interface Annotation {
  annotate: AoePrimitives;
}

/**
 * Sync and pure: annotations go on the source frame and emissions are queued after it, in registration
 * order. Runs on every parsed adapter line except a `session/update` the SDK does not count (see the README).
 */
export type Interpreter = (frame: Frame) => Array<Emission | Annotation>;

/** An adapter's JSON-RPC error response to a client `session/prompt`. */
export interface PromptFailure {
  /** The `sessionId` of the prompt request. */
  sessionId: string;
  /** The JSON-RPC id of the prompt request. */
  requestId: string | number;
  /** The response's `error` object. */
  error: Record<string, unknown>;
}

/** Sync and pure: emissions are queued before the error response, so core reads them first. */
export type PromptErrorInterpreter = (failure: PromptFailure) => Emission[];

/**
 * Changes an adapter request in place (for example a permission request) and returns true, or returns
 * false to have the line forwarded unchanged. `envelope` adds `v` and a fresh `key` to primitives, ready
 * to set as a `_meta.aoe`. Sync; a throw fails the run.
 */
export type RequestRewriter = (request: Record<string, unknown>, envelope: (aoe: AoePrimitives) => Record<string, unknown>) => boolean;

export interface ProxyOptions {
  pluginId: string;
  command: string;
  args?: string[];
  interpreters?: Interpreter[];
  /** Run on each adapter request (a `method` and an `id`) before it is forwarded. */
  rewriteRequest?: RequestRewriter;
  /** Run on each `session/prompt` error response, before it is forwarded. */
  promptErrorInterpreters?: PromptErrorInterpreter[];
  /**
   * The primitives this proxy emits, sent as the hello's `handles`. Default: none, a pass-through proxy.
   * Claim exactly what the interpreters emit: core drops the connection on an unclaimed one and loses
   * the data of a claimed one that is never sent. `monitor` needs `background_task`.
   */
  handles?: Primitive[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Open parent fds (3 and up) handed to the adapter at the same number. Each must be open in this process. */
  passFds?: number[];
  /** Milliseconds between a forwarded signal and SIGKILL. Default 5000. */
  killGraceMs?: number;
  /** Trace path. Default: env AOE_ACP_PROXY_TRACE. */
  tracePath?: string;
  /** The worker side. Default: process.stdin. */
  input?: Readable;
  /** The worker side. Default: process.stdout. */
  output?: Writable;
}
