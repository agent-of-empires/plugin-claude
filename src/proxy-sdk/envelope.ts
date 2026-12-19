// Envelope helpers: idempotency keys, anchors, the hello and frame building.

import { randomBytes } from "node:crypto";
import { splitDelimiter } from "./lines.js";
import type { AoePrimitives, Emission, LeaseOp } from "./types.js";

export const PROTOCOL_VERSION = 1;
export const PRIMITIVE_SCHEMA_VERSION = 3;
export const LEASE_TTL_MIN_MS = 1;
export const LEASE_TTL_MAX_MS = 3_600_000;

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** `<process-random>:<counter>`: unique per process, never reused. */
export class KeyGenerator {
  private readonly prefix = randomBytes(8).toString("hex");
  private counter = 0;

  next(): string {
    this.counter += 1;
    return `${this.prefix}:${this.counter}`;
  }
}

/** The contract requires `op`, though the published schema omits it from `required`. */
export function validateLease(lease: LeaseOp): void {
  if (typeof lease.id !== "string" || lease.id === "") {
    throw new Error("lease.id must be a non-empty string");
  }
  if (!["busy", "task", "compaction"].includes(lease.kind)) {
    throw new Error(`invalid lease kind ${String(lease.kind)}`);
  }
  if (!["acquire", "renew", "release"].includes(lease.op)) {
    throw new Error(`invalid lease op ${String(lease.op)}`);
  }
  if (lease.op === "release") {
    if (lease.ttl_ms !== undefined) {
      throw new Error("lease release must omit ttl_ms");
    }
    return;
  }
  validateTtl(lease.ttl_ms);
}

export function validateTtl(ttl: unknown, label = "lease"): asserts ttl is number {
  if (!Number.isInteger(ttl) || (ttl as number) < LEASE_TTL_MIN_MS || (ttl as number) > LEASE_TTL_MAX_MS) {
    throw new Error(`${label} ttl_ms must be an integer in ${LEASE_TTL_MIN_MS}..${LEASE_TTL_MAX_MS}`);
  }
}

/**
 * No stricter than core's `Timestamp::parse_rfc3339` (aoe-daemon-client/src/time.rs): any
 * offset, `Z` or `z`, a colon-less offset such as `+0130`, a signed year of any digit
 * count (core parses it with `i32::from_str`), any single character between date and
 * time (the `time` crate's Rfc3339 parser skips it without checking), and any number of
 * fraction digits (the `time` crate ignores those past the ninth). Impossible dates are
 * left to core.
 */
const WAKEUP_AT = /^(?:[+-]\d+|\d{4})-\d{2}-\d{2}[\s\S]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})$/;

const LIFECYCLE_PRIMITIVES = ["background_task", "workflow_run", "wakeup", "monitor"] as const;

/** The schema documents these rules but cannot express them. */
function validateLifecycle(aoe: AoePrimitives): void {
  const present = LIFECYCLE_PRIMITIVES.filter((name) => aoe[name] != null);
  if (aoe.ephemeral === true && present.length > 0) {
    throw new Error(`${present.join(", ")} must not be set with ephemeral: true`);
  }
  for (const [name, run] of [
    ["background_task", aoe.background_task],
    ["workflow_run", aoe.workflow_run],
  ] as const) {
    if (!run) {
      continue;
    }
    const id = run.id;
    if (typeof id !== "string" || id.trim() === "") {
      throw new Error(`${name}: id must not be blank`);
    }
    if (run.state !== "started" && run.state !== "ended") {
      throw new Error(`${name} ${id}: state must be "started" or "ended"`);
    }
    if (run.state === "ended") {
      if (run.ttl_ms != null) {
        throw new Error(`${name} ${id}: an ended run must omit ttl_ms`);
      }
    } else {
      validateTtl(run.ttl_ms, `${name} ${id}:`);
    }
  }
  if (aoe.wakeup != null) {
    const at: unknown = aoe.wakeup.at;
    if (typeof at !== "string" || !WAKEUP_AT.test(at)) {
      throw new Error(`wakeup: at must be an RFC 3339 timestamp with an offset, got ${JSON.stringify(at)}`);
    }
  }
}

export function validateEmission(emission: Emission): void {
  if (typeof emission.sessionId !== "string" || emission.sessionId === "") {
    throw new Error("emission.sessionId must be a non-empty string");
  }
  if (!isObject(emission.update)) {
    throw new Error("emission.update must be an object");
  }
  const aoe: unknown = emission.aoe;
  if (!isObject(aoe)) {
    throw new Error("emission.aoe must be an object");
  }
  for (const reserved of ["v", "key", "after_adapter_sequence"]) {
    if (reserved in aoe) {
      throw new Error(`emission.aoe must not set ${reserved}: the SDK owns it`);
    }
  }
  if (emission.aoe.lease) {
    validateLease(emission.aoe.lease);
  }
  validateLifecycle(emission.aoe);
}

/** Builds one framed `session/update` line for an emission. */
export function buildFrame(emission: Emission, key: string, anchor: number): Buffer {
  validateEmission(emission);
  const meta = isObject(emission.update._meta) ? emission.update._meta : {};
  const frame = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: emission.sessionId,
      update: {
        ...emission.update,
        _meta: { ...meta, aoe: { ...emission.aoe, v: PRIMITIVE_SCHEMA_VERSION, key, after_adapter_sequence: anchor } },
      },
    },
  };
  return Buffer.from(JSON.stringify(frame) + "\n");
}

/** The update of session/update params, read like core: `params.update`, else positional `params[1]`. */
export function sessionUpdateOf(params: unknown): unknown {
  if (Array.isArray(params)) {
    return params[1];
  }
  return isObject(params) ? params.update : undefined;
}

const RAW_VALUE_PREFIX = "$serde_json::private::";

/**
 * True when any object anywhere in the frame (including inside arrays and the `method` field) has a key
 * serde_json treats as a raw value wrapper. Core's parser replaces such an object with the content of its
 * string value, which `JSON.parse` leaves in place, so the two would read different frames. The walk is
 * iterative so deep nesting cannot overflow the stack.
 */
export function hasRawValueKey(value: Record<string, unknown>): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const item of node) {
        stack.push(item);
      }
    } else if (isObject(node)) {
      for (const key of Object.keys(node)) {
        if (key.startsWith(RAW_VALUE_PREFIX)) {
          return true;
        }
        stack.push(node[key]);
      }
    }
  }
  return false;
}

/** Deletes `_meta.aoe` from a session/update object's update, and `_meta` when that empties it. */
function stripItem(item: unknown): boolean {
  const update = isObject(item) ? sessionUpdateOf(item.params) : undefined;
  const meta = isObject(update) ? update._meta : undefined;
  if (!isObject(update) || !isObject(meta) || !("aoe" in meta)) {
    return false;
  }
  delete meta.aoe;
  if (Object.keys(meta).length === 0) {
    delete update._meta;
  }
  return true;
}

const isUpdate = (item: unknown): boolean => isObject(item) && item.method === "session/update";

function parseBody(line: Buffer): { value: unknown; delimiter: Buffer } | null {
  const { body, delimiter } = splitDelimiter(line);
  try {
    return { value: JSON.parse(body.toString("utf8")), delimiter };
  } catch {
    return null;
  }
}

/**
 * Removes `_meta.aoe` from the update (object or positional params) of a session/update line, or from each
 * session/update element of a top-level batch array (core's process runner drops those
 * on the session path, so this is defense in depth and batch elements are not counted),
 * so an adapter cannot forge primitives that core trusts as proxy-validated.
 * Keeps the line's delimiter and every other key; drops `_meta` when it ends up empty.
 * Returns the line untouched when there is nothing to strip.
 */
export function stripAdapterAoe(line: Buffer): Buffer {
  const parsed = parseBody(line);
  if (!parsed) {
    return line;
  }
  const { value, delimiter } = parsed;
  const items = Array.isArray(value) ? value.filter(isUpdate) : isUpdate(value) ? [value] : [];
  // Not `some`: every item must be stripped.
  if (!items.map(stripItem).includes(true)) {
    return line;
  }
  return Buffer.concat([Buffer.from(JSON.stringify(value)), delimiter]);
}

/** Type-sensitive id key: 1 and "1" differ. */
export function idKey(id: unknown): string | null {
  return typeof id === "string" || typeof id === "number" ? `${typeof id}:${String(id)}` : null;
}

/**
 * Merges the proxy hello into an initialize result line, keeping the line's
 * delimiter and every other key. Returns the line untouched when it is not an
 * object with an object result.
 */
export function injectHello(line: Buffer, pluginId: string): Buffer {
  const { body, delimiter } = splitDelimiter(line);
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    return line;
  }
  if (!isObject(value) || !isObject(value.result)) {
    return line;
  }
  const result = value.result;
  const meta = isObject(result._meta) ? result._meta : (result._meta = {});
  const aoe = isObject(meta.aoe) ? meta.aoe : (meta.aoe = {});
  aoe.proxy = { plugin_id: pluginId, protocol_version: PROTOCOL_VERSION, primitive_schema_version: PRIMITIVE_SCHEMA_VERSION };
  return Buffer.concat([Buffer.from(JSON.stringify(value)), delimiter]);
}
