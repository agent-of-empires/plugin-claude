# Claude

Claude Code integration plugin for Agent of Empires

An [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
plugin. It declares a runtime worker that speaks JSON-RPC 2.0 over
newline-delimited JSON on stdio. The worker is a no-op for now: it answers every
request with `-32601`. It claims the bundled `claude` terminal tool, declaring its
launch, hooks and trust data in the manifest, and takes over the bundled `claude`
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
the initialize result (plugin id `agent-of-empires.claude`, protocol 1, primitive
schema 3).

Async `Agent` and subagent frames are not interpreted by the plugin: the proxy
relays them untouched and adds no `_meta.aoe` to them. Core tracks child sessions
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
  Claude's transcript under `CLAUDE_CONFIG_DIR` (else `~/.claude`), or inside the
  container for a sandbox launch. It is off because core still parses Claude's own
  `_meta` on a proxied stream and would emit each of these twice. The flag goes away
  once core gates both that parsing and `spawn_task_tailer` on `is_proxied()`.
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

## Terminal tool claim

The manifest claims the bundled `claude` terminal tool and declares its launch, reply
fallback, hooks and trust data.

- Interim cost of claiming the terminal tool: new claude sessions get no
  `--resume`/`--session-id` and no conversation id capture (the plugin cannot declare
  them at API 52; tracked in #3 and core #5313/#5314), and no sandbox mounts (tracked
  in #4). While the plugin claims the tool, every sandboxed claude launch gets a staged
  config directory at `/root/.claude` that holds only the AoE hooks and the trust record;
  the host `~/.claude` files (credentials, settings, transcripts) are not copied. Existing
  sandboxed sessions with a bundled resume binding also cannot resume (needs core and #4).
  Hook installation also becomes strict under a plugin declaration: a malformed
  `~/.claude/settings.json` now fails the hook install instead of being read as empty (the
  bundled fallback is non-strict). Do not feature or release the plugin before #3 and #4 land.

## Layout

```
aoe-plugin.toml        the manifest (runtime worker, claude tool launch/hooks/trust, ACP takeover)
package.json           build + dev tooling (tsc, eslint, vitest)
tsconfig.json
src/
  index.ts             the JSON-RPC worker loop
  rpc.ts               response builders
  proxy.ts             the claude-proxy entrypoint
  launch-config.ts     reads the AOE_PROXY_LAUNCH_CONFIG file
  interpreters.ts      buildInterpreters: registers the Claude interpreters (behind AOE_CLAUDE_INTERPRETERS)
  proxy-sdk/           the ACP proxy SDK
  interpreters/        Claude lifecycle interpreter, tracker, transcript and journal tailers
scripts/
  write-aoe-wrapper.mjs generates the plugin-relative launchers
  bench-proxy.mjs      added latency and peak RSS of claude-proxy (CI parity job)
test/                  worker-contract and framing tests
test/interpreters/     interpreter, tailer and tracker tests
test/e2e/              install smoke, proxy-hello lint-stream check and parity launch cases against the pinned aoe release
                       (npm run test:e2e, npm run test:parity; both need tmux on PATH)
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
merging it tags and publishes a release with a source archive and its `sha256`.
See [RELEASING.md](RELEASING.md).

## License

MIT
