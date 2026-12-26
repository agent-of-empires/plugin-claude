# Changelog

All notable changes to Claude will be documented in this file.

The format follows [Conventional Commits](https://www.conventionalcommits.org/).

## [0.4.0](https://github.com/agent-of-empires/plugin-claude/compare/v0.3.0...v0.4.0) (2026-12-26)


### Features

* **acp:** background task, workflow and wakeup interpreters ([#52](https://github.com/agent-of-empires/plugin-claude/issues/52)) ([b0d90a4](https://github.com/agent-of-empires/plugin-claude/commit/b0d90a4e3e78834fda69d46e606962e0d495fe17))
* **acp:** protocol 2, schema v4, profile data and rate_limit/turn_error emitters ([#77](https://github.com/agent-of-empires/plugin-claude/issues/77)) ([07f5dfc](https://github.com/agent-of-empires/plugin-claude/commit/07f5dfc58b3bff2e126e39652b7338b17cd63ab5))
* **acp:** tool-call interpreters for parent, memory recall, plan, diff and presentation ([#68](https://github.com/agent-of-empires/plugin-claude/issues/68)) ([8926f85](https://github.com/agent-of-empires/plugin-claude/commit/8926f85138f97110fe6a75267ca4f7b7c71351be))
* **manifest:** claim the claude tool with launch, hooks and trust data ([#49](https://github.com/agent-of-empires/plugin-claude/issues/49)) ([e79d2cc](https://github.com/agent-of-empires/plugin-claude/commit/e79d2ccc6ee065cef660d3d8d86981ace934b8bc))
* **manifest:** declare claude pane detection and port detection fixtures ([#69](https://github.com/agent-of-empires/plugin-claude/issues/69)) ([ae799fd](https://github.com/agent-of-empires/plugin-claude/commit/ae799fdd35034ee6ba5a3582a85646cb1a85e5c3))


### Bug Fixes

* **manifest:** treat detection and provider_versions as plugin-only in the fallback comparison ([#93](https://github.com/agent-of-empires/plugin-claude/issues/93)) ([aa43cde](https://github.com/agent-of-empires/plugin-claude/commit/aa43cdeac5a92880b2d889d6c29a8f87be840df6))
* **proxy-sdk:** follow-ups from [#41](https://github.com/agent-of-empires/plugin-claude/issues/41) (strip adapter _meta.aoe, wakeup.at, trace docs, test hardening) ([#54](https://github.com/agent-of-empires/plugin-claude/issues/54)) ([7434b1f](https://github.com/agent-of-empires/plugin-claude/commit/7434b1fb04acf425f4f2c401f5f798d3be31e52c))

## [0.3.0](https://github.com/agent-of-empires/plugin-claude/compare/v0.2.0...v0.3.0) (2026-12-18)


### Features

* **acp:** add claude proxy entrypoint and ACP takeover declaration ([#41](https://github.com/agent-of-empires/plugin-claude/issues/41)) ([e40e60c](https://github.com/agent-of-empires/plugin-claude/commit/e40e60c572dcfbd2121f1286f6af1422ef2addfa))

## [0.2.0](https://github.com/agent-of-empires/plugin-claude/compare/v0.1.0...v0.2.0) (2026-12-03)


### Features

* **proxy:** shared ACP proxy SDK (passthrough, write mutex, leases, hello, trace) ([#18](https://github.com/agent-of-empires/plugin-claude/issues/18)) ([d054676](https://github.com/agent-of-empires/plugin-claude/commit/d054676215e382b618598c45fb352ea65f03c392))

## [Unreleased]
