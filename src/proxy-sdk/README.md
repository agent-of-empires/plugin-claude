# ACP proxy SDK

An inline stdio proxy between the aoe worker (the proxy's own stdin/stdout, NDJSON) and a spawned ACP adapter (stderr inherited). It relays both directions byte for byte, except for annotated frames (below), rewritten requests and except that it strips `_meta.aoe` from adapter `session/update` frames, including an unterminated last line and the `session/update` elements of a batch array, which are stripped but not counted because core's runner drops array lines (an adapter cannot forge primitives core trusts as proxy-validated). It only does five things: strip that key, add the `_meta.aoe.proxy` hello to the initialize result, apply `rewriteRequest` to adapter requests (a request is re-serialized only when it reports a change and re-serializing the untouched line gives back the same bytes, so no other value can change: otherwise, for example with an integer beyond 2^53, the line is forwarded as is), run interpreters over agent-to-client frames (which may emit frames or annotate the source frame), and manage leases. Contract: core `docs/development/internals/acp-primitive-contract.md`. The vendored schema (`schema/aoe-meta-v4.schema.json`) is core's `assets/aoe-meta-v4.schema.json` at commit 53a35e4b28ed7f1eb9b23fbda158655d3d7e2383 (after core #7619 and #7705).

```ts
import { createProxy } from "./proxy-sdk/index.js";

const proxy = createProxy({
  pluginId: "claude",
  command: "claude-agent-acp",
  // The primitives the interpreters emit, sent as the hello's `handles` (default none).
  // Core drops the connection on an unclaimed primitive (leases and turn_error ride on `ephemeral`). `monitor` needs `background_task`.
  handles: ["parent_tool_call", "ephemeral"],
  interpreters: [
    // Sync and pure. Runs on agent-to-client frames only, and on a session/update only
    // when it is counted (see below). `annotate` goes on the source frame itself;
    // emissions are queued after it, in registration order.
    ({ value, raw }) => {
      const params = value.params as { update?: { toolCallId?: string } } | undefined;
      if (value.method !== "session/update" || params?.update?.toolCallId !== "c2") {
        return [];
      }
      return [
        { annotate: { parent_tool_call: "c1" } },
        { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "c1" }, aoe: {} },
      ];
    },
  ],
  // Sync and pure. Runs on each adapter error response to a client session/prompt;
  // emissions are queued ahead of that response, so core reads them first (turn_error).
  promptErrorInterpreters: [({ sessionId, error }) => []],
});
// run() starts the adapter and sets up the output writer synchronously, so emit
// and lease calls are valid right after it. A Proxy is single-use. If run() fails
// at startup (for example a bad trace path), emit and lease calls throw "proxy is
// not running", so attach the catch before using them.
const done = proxy.run();
done.catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
const id = proxy.leases.acquire({ sessionId: "s1", kind: "busy", ttlMs: 60_000 }); // renewed at ttl/2
proxy.leases.release(id);
process.exitCode = await done; // the adapter's exit status, after output is flushed
// A write the worker never reads stays pending after run() settles, and would
// keep the process alive.
process.exit();
```

- The SDK adds `v`, `key` (`<process-random>:<counter>`) and `after_adapter_sequence` (the adapter `session/update` count so far). Emissions must not set `v`, `key` or `after_adapter_sequence`.
- An interpreter may return `{ annotate: primitives }` to set `_meta.aoe` on the adapter's own frame instead of emitting a copy. The SDK adds `v` and `key` but no `after_adapter_sequence`, so the frame stays a counted adapter frame, and keeps the adapter's other `_meta`. Annotations from several interpreters merge into one, and the merged result follows the lifecycle rules below. Setting one primitive twice for a frame, or annotating a response, another method or a `session/update` without an update object (a null update included), fails the run; an empty annotation does nothing. Only an annotated line is re-serialized (integers above 2^53 in it lose precision).
- Interpreters run before the source line is written. Whatever they emit meanwhile (returned, `proxy.emit`, lease calls) is held and queued after it. If an interpreter throws, or an annotation or held emission is invalid, the run fails and the source line is not forwarded.
- An adapter `session/update` frame is counted only if it is a notification (no non-null `id`) that has an `update` key (even null) or a `params[1]`, decided on the bytes forwarded to the worker, so a frame whose strip rewrites `1e400` to `null` counts (elements of a top-level batch array are not counted, but each is validated like a single frame: a raw value key anywhere or a non-object update in a `session/update` element fails the run). Any `_meta.aoe` on the update of any `session/update` frame, counted or not (object `params.update` or positional `params[1]`) is removed before it reaches the worker (only that line is re-serialized, so JSON numbers beyond 2^53 elsewhere in it lose precision; an empty `_meta` is dropped). Interpreters do not run on an uncounted `session/update`, so no emission is anchored to a frame without a number; they still run on responses and other methods. They receive the adapter's original frame and raw bytes. A `session/update` whose update is neither an object nor null (core also decodes a sequence form) fails the run and nothing from that line is forwarded, for a complete line and for an unterminated last line alike (one shared check). An adapter line with a `$serde_json::private::` key in any object anywhere in the frame (any depth, including inside arrays and the `method` field) fails the run (core's parser would replace that object with the content of the key's string value). Proxy-emitted frames never take a number.
- `proxy.emit(emission)` and the lease calls are valid only once `run()` has started successfully; before that, or if `run()` rejected at startup, they throw "proxy is not running". After the run ends, emits are ignored and `leases.acquire` throws. `emit` may be called from any async source. Relayed traffic is flow-controlled: a source is paused while more than 1 MiB is queued for its sink. Interpreter, `emit` and lease frames are not throttled, so their volume is the caller's to bound. Writes go through one FIFO queue of whole lines.
- The hello is `_meta.aoe.proxy = {plugin_id, protocol_version: 2, primitive_schema_version: 4, handles}`. `createProxy` throws when `handles` has `monitor` without `background_task`.
- Lease frames carry an empty `agent_message_chunk` marked `ephemeral`, so core applies the lease and drops the frame.
- `SIGINT`, `SIGTERM` and `SIGHUP` are forwarded to the adapter once, then SIGKILL after `killGraceMs` (default 5000). Client EOF ends the adapter's stdin.
- `run()` resolves with the adapter's exit status after all output is flushed to the worker. `killGraceMs` bounds both the SIGKILL escalation and the shutdown flush: once the adapter has exited, the worker has `killGraceMs` to drain what is queued. If it stalls longer, the queued output is dropped, the adapter's pipes are destroyed and `run()` rejects with an "output abandoned after killGraceMs" error instead of resolving. A forced pipe close at the deadline (the adapter exited but its stdout stayed open, for example because a subprocess inherited it) also counts as abandoned output and makes `run()` reject.
- A trailing line without a delimiter is stripped of `_meta.aoe` like any other; interpreters do not run on it and nothing is emitted after it.

## passFds

`passFds` (option) lists file descriptors forwarded to the adapter child. Each entry is an open parent fd handed to the child at the same number (the child's `stdio[fd]` is `fd`, gaps are ignored). Entries below 3 are rejected. The claude entrypoint forwards fd 9 only when argv has `--env-file /dev/fd/9`.

## Lifecycle rules

The schema cannot express these, so `emit` rejects them:

- `background_task`, `workflow_run`, `wakeup` and `monitor` must not be set with `ephemeral: true`.
- `id` must not be blank.
- `state` must be `started` or `ended`.
- `started` needs `ttl_ms`, an integer in 1..3600000.
- `ended` must omit `ttl_ms`.
- `wakeup.at` must be an RFC 3339 timestamp with an offset (checked no stricter than core, so a year with a sign and any digit count, any separator character and any number of fraction digits also pass).
- `rate_limit.resets_at`, when set, is checked the same way; `rate_limit.window` has at most 64 characters; `rate_limit.status`, `rate_limit.overage` and `turn_error.kind` must be one of the schema's values.

## Trace

With env `AOE_ACP_PROXY_TRACE=<path>` (or the `tracePath` option):

- `<path>`: the exact bytes written to the worker, in write order. Replay with `aoe acp lint-stream <path> --require-hello`.
- `<path>.client`: the bytes received from the worker.

Both files are mode 0600. A trace failure is fatal: `run()` rejects and the adapter is killed.

Warnings:

- The trace is not redacted. Both files hold the full prompts and responses as plain text. Enable it only when you accept that, and delete both files afterwards.
- Both files are opened with `w`, so a launch truncates any existing file at those paths. Two launches truncate each other's files when any of their files overlap, so pick paths where neither the file nor its `.client` companion matches another launch's (`trace` and `trace.client` collide).
