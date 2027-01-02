# Claude

Claude Code integration plugin for Agent of Empires

An [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
plugin. It declares a runtime worker that speaks JSON-RPC 2.0 over
newline-delimited JSON on stdio. The worker is a no-op for now: it answers every
request with `-32601`. It claims the bundled `claude` terminal tool, declaring its
launch, hooks, trust and pane detection data in the manifest, and takes over the bundled `claude`
ACP agent behind a proxy, `claude-proxy` (see below).

## Install into Agent of Empires

```bash
# from a local checkout
aoe plugin install ./claude

# or from GitHub once published
aoe plugin install gh:your-org/claude
```

The host runs the manifest's `[[runtime.build]]` steps at install time and then
launches the plugin-relative worker entrypoint under `.aoe-build/`. Manage the
plugin from the TUI, the web dashboard, or `aoe plugin {enable,disable,update}`.

## Proxy entrypoint

`claude-proxy` (`src/proxy.ts`, launcher `.aoe-build/node/bin/claude-proxy`) is the
plugin proxy the host puts between its ACP runner and the Claude adapter. It is
built on the SDK in `src/proxy-sdk/` and registers no interpreters unless
`AOE_CLAUDE_INTERPRETERS=1` (below): it
relays the adapter's stream byte for byte and adds the `_meta.aoe.proxy` hello to
the initialize result (plugin id `agent-of-empires.claude`, protocol 2, primitive
schema 4). With or without that flag it also adds `_meta.aoe.option_preview` to
AskUserQuestion options that have a preview, and `_meta.aoe.plan_proposal` to the
ExitPlanMode permission request. The hello's `handles` is empty unless `AOE_CLAUDE_INTERPRETERS=1`; then it
lists exactly the primitives the interpreters emit (`HANDLES` in `src/interpreters.ts`),
and core skips its own Claude parsing for each one. The proxy never sends a second copy of an
adapter `tool_call`: it forwards the frame, adding `_meta.aoe` to it in place when an
interpreter has a primitive for it, and anchors its own frames after it.

Async `Agent` launches and subagent lifecycle frames get no `_meta.aoe` (a subagent's
`tool_call` still gets `parent_tool_call`, below). The plugin reads `subagent_update` only to
follow and end the background tasks of that subagent. Core tracks child sessions
through the ACP subagents RFD (`subagent_update`) and still parses the legacy
`_meta.claudeCode` async launch itself; its transcript tailer runs only without RFD
support. The plugin has no output-file tailer, because the v3 `background_task`
primitive has no progress field. Reopen this if core adds a progress primitive or
drops its own tailer.

- Argv: `claude-proxy <adapter command> [adapter args...]`. There is no `--`
  separator. With no adapter command it prints a usage line and exits 2.
- Env: `AOE_PROXY_LAUNCH_CONFIG` is removed from the adapter's environment.
  Everything else is inherited.
- Launch config: `AOE_PROXY_LAUNCH_CONFIG` is the path to a JSON file with
  `store_root`, `container_id` (or null) and `session_id`. The proxy reads it
  (`src/launch-config.ts`) and hands it to `buildInterpreters`
  (`src/interpreters.ts`). If the file is unreadable or invalid it warns on stderr
  and continues without it.
- `AOE_CLAUDE_INTERPRETERS=1` turns on the Claude interpreters (default off): background
  `Bash` and `Workflow` tasks, `TaskStop`, `ScheduleWakeup` and `Monitor` become
  `_meta.aoe` lifecycle primitives, and task ends and workflow progress are read from
  Claude's transcript (the main session's, also for a subagent's task) under
  `CLAUDE_CONFIG_DIR` (else `~/.claude`), or inside the container for a sandbox launch. A Workflow uses only `workflow_run` on the
  wire (one task lease and one Background pane row); the tracker keeps its task id
  locally for transcript notifications and `TaskStop`. A wakeup carries a lease until its wake time, plus 30
  minutes while its prompt is still open (renewed past an hour), or until a prompt of
  its session opens or ends before that. It doesn't stop a conversation reset. A `usage_update` that carries `_claude/rateLimit` becomes `rate_limit`, and a
  `session/prompt` error with a known `errorKind`, or a missing login, becomes a
  `turn_error` sent just before that error. Both ride on `ephemeral` frames. A
  `rate_limit` error also carries its reset time, from its quota report or its message. A
  turn nobody prompted whose whole output is one limit sentence becomes a `rate_limit`
  too, with the reset time the sentence names. A sentence whose reset cannot be read, or has
  just passed, names none: core parks the session and retries later. Core 1.31.0 ignores
  such a window, so it does not park there (agent-of-empires#8047). The
  flag is off by default because core still parses Claude's own `_meta` on a proxied
  stream and would emit each of these twice. The flag goes away once core gates both that
  parsing and `spawn_task_tailer` on `is_proxied()`.
  The same flag turns on the tool-call interpreter
  (`src/interpreters/claude-tool-calls.ts`), which annotates `_meta.aoe` on the adapter's
  own `tool_call`: `parent_tool_call` from `claudeCode.parentToolUseId`, `memory_recall`
  from the `memory_recall` tool, `plan_proposal` from the `ExitPlanMode` plan, and
  `tool_presentation` (label only: the plugin sets no `role`) for `Skill`, `claude-skill`
  and `Workflow`. A Write's `toolResponse` (create or update) becomes a standard `diff`
  content block on a separate `tool_call_update`, each side capped at 16 KiB as in core,
  unless the frame has a diff already. A `tool_call_update` with a heartbeat id
  (`<id>-heartbeat-<N>`) is marked `ephemeral`, so core drops it. This covers only adapters
  that send such ids; the `claude-agent-acp` that core bundles no longer sends them. Frames
  of a session that is loading produce nothing. Still in core: the compaction text (the
  adapter already sends a typed `compaction_update`, so no frame is needed).
- Fds: fd 9 is passed to the adapter at the same number only when the adapter
  argv has `--env-file /dev/fd/9` or `--env-file=/dev/fd/9` (the sandbox
  contract). A bare `/dev/fd/9` passes nothing, and no other extra fd is passed.
- The manifest declares the `acp` table with `failure_policy = "neutral_boot"` and
  no `adapter`, `env` or `compat` table. The adapter pin is intentionally left to
  the host's bundled `claude-agent-acp`.
- Launch path: the host runs the generated `.aoe-build/node/bin/claude-proxy`, which
  execs `node -- proxy.js` so Node does not read `--env-file /dev/fd/9` itself. The
  npm `bin` entry runs `proxy.js` directly and is not safe for sandboxed launches
  on macOS.
- Trace: `AOE_ACP_PROXY_TRACE=<path>` writes unredacted prompts and responses to
  `<path>` and `<path>.client`, so delete them after use. Two launches truncate each
  other's files when any of their files overlap, so pick paths where neither the file
  nor its `.client` companion matches another launch's (`trace` and `trace.client` collide). See
  `src/proxy-sdk/README.md`.
- Measured added latency per update and RSS (`node scripts/bench-proxy.mjs`, 3 rounds of
  5000 updates, node 22, difference of the proxied and direct quantiles, CI runners). The
  target is an added p95 under 2 ms.

  | runner | added p50 | added p95 | added p99 | peak RSS |
  | --- | --- | --- | --- | --- |
  | linux/x64 | 0.132 ms | 0.257 ms | 0.595 ms | 60 MB |
  | darwin/arm64 | 0.153 ms | 0.737 ms | 2.646 ms | 55 MB |
- Costs of declaring a proxy (core `docs/plugin-api.md`, v1.30.0): an agent row
  that declares a proxy is not probed, so its model and mode catalog stays empty
  until a real session runs; the bundled disk import of Claude conversations is
  not offered; and `aoe session import --structured` refuses it.

## Profile

`[agent_integrations.profile]` declares the client profile the dashboard draws Claude
sessions with, including the sign-in steps (`claude auth login` or `ANTHROPIC_API_KEY`),
the native-binary startup error hints, `use_agent_wording = false` and the startup banner
that auto-naming drops from a terminal capture. A declared profile replaces core's bundled
Claude profile as a whole, so every presentation field of core's `CLAUDE` profile (`src/acp/agent_profiles.rs`) is copied into it. Keep them in sync.
Only the banner may be left out: core then uses its own.

`tool_presentations` declares the tool card headers. It replaces core's header table as a
whole, so it is a copy of core 1.32.0's.

## Terminal tool claim

The manifest claims the bundled `claude` terminal tool and declares its launch,
hooks, trust data and companion extension.

- Interim cost of claiming the terminal tool: new claude sessions get no
  `--resume`/`--session-id` and no conversation id capture. Core 1.32.0 has what those
  declarations need (core #7641 and #8021), except that restarting a running
  session that was never prompted still fails once (core #7612). They are not declared yet
  (tracked in #3).
  Until then core also refuses `aoe session set-session-id` with an id for these sessions
  (core #8381). Sandboxed launches keep the fallback's mounts, but core mounts neither the
  declared hooks nor the declared trust record over them (core #6160). Existing sandboxed
  sessions with a bundled resume binding also cannot resume (needs core and #4). Hook installation also becomes strict under a plugin declaration: a malformed
  `~/.claude/settings.json` now fails the hook install instead of being read as empty (the
  bundled fallback is non-strict). Do not feature or release the plugin before #3 and #4 land.

`[agent_integrations.store]` declares where Claude keeps its conversations:
`CLAUDE_CONFIG_DIR`, else `~/.claude`, pinned per conversation and not exported for the
default folder. It changes nothing while core ships its bundled `claude` fallback: core
routes by the fallback's store, and refuses the plugin's whole `claude` declaration if the
two differ. The manifest test compares them at the pinned core release. It also declares the
transcript layout, `projects/{cwd}/{id}.jsonl`. Core's Claude profile still supplies the
fullscreen probe (agent-of-empires#8464).

## Pane approvals

`replies = true` and `[agent_integrations.extension]` ship the Claude Code companion
extension in `claude-extension/` under `~/.claude/skills/agent-of-empires-claude/`. Claude
Code's skills-directory plugin loader auto-loads that directory because it holds
`.claude-plugin/plugin.json` and `hooks/hooks.json`; no marketplace or separate register
step is needed. `claude plugin list` shows it as `agent-of-empires-claude@skills-dir`
(loaded) and `claude plugin details agent-of-empires-claude@skills-dir` lists its
`PermissionRequest` hook (checked on Claude Code 2.1.358). Its `PermissionRequest` hook
(`scripts/permission-request.mjs`, invoked by the shell-form `command` string in
`hooks/hooks.json`) writes the pending approval to
`integration-agent-of-empires.claude.json` in the session's hook directory with
`reply_keys = ["F12"]` and refreshes it every 5 seconds. The report title carries the full
operation as JSON without clipping; if the full prompt cannot fit the 64 KiB report, the
hook publishes nothing and Claude keeps its own dialog. When Claude offers permission
suggestions, the title also states each destination (persistence) and rule scope that
allow always grants; it does not offer allow always when a suggestion cannot be stated in
full. The host shows the prompt and writes `integration-agent-of-empires.claude.reply.json`
when the user answers; the hook reads that reply, answers the permission in-process (allow,
allow always with the permission suggestions, or deny) and removes the report and reply
files. It does not publish for `AskUserQuestion`, for `dontAsk`/`bypassPermissions`, outside
an AoE instance, or for a conversation the session-id sidecar names differently.

A Yes in Claude's own terminal dialog does not terminate Claude's `PermissionRequest`
hook, so the hook also watches the session transcript for the `call-started` entry Claude
writes when the permission is accepted, and stops and removes its report immediately
(including for a long-running command). Lifecycle hooks (`UserPromptSubmit`, `Stop`,
`StopFailure`, `Interrupt`, `SessionEnd`) run `scripts/retire-report.mjs` to retire the
session's report as a fallback; `PostToolUse` and `PostToolUseFailure` preserve the report
because an earlier call with the same tool and input cannot be told apart from a pending
prompt. If another live
prompt replaces the report, the previous hook notices it no longer owns the file and exits
without touching the new one. The `PermissionRequest` hook has a 1800 second timeout: when
it expires Claude stops the hook and the AoE prompt disappears while Claude's own terminal
dialog stays open, so answer in the terminal or from AoE before then.

The built-in `reply_fallback` keys (`1`, `2`, `3`) are gone because the manifest refuses
them with native replies enabled. With `replies = true`, skipping the companion extension
loses the `1`/`2`/`3` approval keys in AoE for Claude: no prompt is published, Claude keeps
its own dialog and the pane hooks keep status detection.

## Layout

```
aoe-plugin.toml        the manifest (runtime worker, claude tool launch/hooks/trust, ACP takeover, companion extension)
package.json           build + dev tooling (tsc, eslint, vitest)
tsconfig.json
claude-extension/      the Claude Code plugin installed by the companion extension
  .claude-plugin/plugin.json
  hooks/hooks.json     PermissionRequest and lifecycle cleanup hook declarations
  scripts/             report/reply helpers, the PermissionRequest hook and lifecycle cleanup
src/
  index.ts             the JSON-RPC worker loop
  rpc.ts               response builders
  proxy.ts             the claude-proxy entrypoint
  launch-config.ts     reads the AOE_PROXY_LAUNCH_CONFIG file
  interpreters.ts      buildInterpreters: registers the Claude interpreters (behind AOE_CLAUDE_INTERPRETERS)
  proxy-sdk/           the ACP proxy SDK
  interpreters/        Claude lifecycle and tool-call interpreters, tracker, transcript and journal tailers
scripts/
  write-aoe-wrapper.mjs generates the plugin-relative launchers
  bench-proxy.mjs      added latency and peak RSS of claude-proxy (CI parity job)
test/                  worker-contract, framing and extension tests
test/extension/        PermissionRequest hook and report/reply helper tests
test/interpreters/     interpreter, tailer and tracker tests
test/e2e/              install smoke, proxy-hello lint-stream check, parity launch cases and the subagent child
                       case against the pinned aoe release (npm run test:e2e, npm run test:parity; both need
                       tmux on PATH, and on Linux `npx playwright install --with-deps chromium`)
                       *.docker.test.ts run only with npm run test:e2e:docker, which needs
                       Docker; the uninstall case is Linux only
tests/aoe-pin.toml     the single core pin (version + rev)
tests/parity/          parity case list
tests/manifest/        Rust crate that validates the manifest against a pinned core release
```

## Develop

```bash
npm ci          # install deps
npm run lint    # eslint
npm run build   # compile TypeScript to .aoe-build/dist/
npm test        # vitest (run the build first: the proxy tests spawn .aoe-build/dist/proxy.js)
```

Validate the manifest against the pinned core release:

```bash
cargo fmt --check --manifest-path tests/manifest/Cargo.toml
cargo test --locked --manifest-path tests/manifest/Cargo.toml
```

Run the parity checks (manifest crate, then an install smoke against the pinned
core release):

```bash
npm run test:parity
```

The smoke downloads the release tarball into a private temporary directory and
compares it against the `.sha256` file published on the same release URL. That
detects a corrupt download but not a replaced asset. Pinning a sha256 per asset
is deferred.

The core pin lives in `tests/aoe-pin.toml` (`version` and `rev`). To bump it:

1. Set `version` and `rev` in `tests/aoe-pin.toml`.
2. Set the same `rev` in `tests/manifest/Cargo.toml`; the crate test fails if the two differ.
3. Refresh the lockfile: `cargo update -p aoe-plugin-api --manifest-path tests/manifest/Cargo.toml`.
4. Run `npm run test:parity`.

Case list: `tests/parity/cases.toml`. Core e2e tests that cannot be ported yet are listed in `tests/parity/ported-from-core.toml`.

The worker build output goes to `.aoe-build/` only.

See the [plugin authoring guide](https://agent-of-empires.com/docs/development/writing-plugins/)
and the [plugin API reference](https://agent-of-empires.com/docs/api/plugin-api/).

## Release

release-please opens a `chore(release): X.Y.Z` PR on every push to `main`;
merging it creates a draft. The release workflow checks and packages that commit before publication.
See [RELEASING.md](RELEASING.md).

## License

MIT
