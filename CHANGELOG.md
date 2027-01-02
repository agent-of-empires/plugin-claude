# Changelog

All notable changes to Claude will be documented in this file.

The format follows [Conventional Commits](https://www.conventionalcommits.org/).

## [0.4.0](https://github.com/agent-of-empires/plugin-claude/compare/v0.3.0...v0.4.0) (2027-01-02)


### Features

* **acp:** background task, workflow and wakeup interpreters ([#52](https://github.com/agent-of-empires/plugin-claude/issues/52)) ([b0d90a4](https://github.com/agent-of-empires/plugin-claude/commit/b0d90a4e3e78834fda69d46e606962e0d495fe17))
* **acp:** protocol 2, schema v4, profile data and rate_limit/turn_error emitters ([#77](https://github.com/agent-of-empires/plugin-claude/issues/77)) ([07f5dfc](https://github.com/agent-of-empires/plugin-claude/commit/07f5dfc58b3bff2e126e39652b7338b17cd63ab5))
* **acp:** rewrite AskUserQuestion and ExitPlanMode requests in the proxy ([#108](https://github.com/agent-of-empires/plugin-claude/issues/108)) ([efe6061](https://github.com/agent-of-empires/plugin-claude/commit/efe6061215b078272a2ffa91a8c902fdefdb96f2))
* **acp:** tool-call interpreters for parent, memory recall, plan, diff and presentation ([#68](https://github.com/agent-of-empires/plugin-claude/issues/68)) ([8926f85](https://github.com/agent-of-empires/plugin-claude/commit/8926f85138f97110fe6a75267ca4f7b7c71351be))
* **integration:** publish pane permission prompts and answer replies ([#114](https://github.com/agent-of-empires/plugin-claude/issues/114)) ([7a06795](https://github.com/agent-of-empires/plugin-claude/commit/7a067952ce156f62b3a8994c4adb75af8cf4e03c))
* **manifest:** claim the claude tool with launch, hooks and trust data ([#49](https://github.com/agent-of-empires/plugin-claude/issues/49)) ([e79d2cc](https://github.com/agent-of-empires/plugin-claude/commit/e79d2ccc6ee065cef660d3d8d86981ace934b8bc))
* **manifest:** declare claude pane detection and port detection fixtures ([#69](https://github.com/agent-of-empires/plugin-claude/issues/69)) ([ae799fd](https://github.com/agent-of-empires/plugin-claude/commit/ae799fdd35034ee6ba5a3582a85646cb1a85e5c3))
* **manifest:** declare claude's resume command ([#126](https://github.com/agent-of-empires/plugin-claude/issues/126)) ([23d3572](https://github.com/agent-of-empires/plugin-claude/commit/23d357275adf795e68a3921a380655b592f1b440))
* **profile:** declare Claude's startup banner ([#140](https://github.com/agent-of-empires/plugin-claude/issues/140)) ([3ccd703](https://github.com/agent-of-empires/plugin-claude/commit/3ccd703706e8b1a89f744507ba3ae6b6b5320221))
* **profile:** declare the Advisor tool card header ([#118](https://github.com/agent-of-empires/plugin-claude/issues/118)) ([c9a3d06](https://github.com/agent-of-empires/plugin-claude/commit/c9a3d06626a2b15a8eb6d7b8928740bd9a1ca57a))
* **store:** declare Claude's conversation store ([#122](https://github.com/agent-of-empires/plugin-claude/issues/122)) ([90f1b0d](https://github.com/agent-of-empires/plugin-claude/commit/90f1b0dd0909f4f7820abe8b051d081a2801e0c7))


### Bug Fixes

* **acp:** cover wakeups with a lease and park on limits that come as text ([#102](https://github.com/agent-of-empires/plugin-claude/issues/102)) ([f2ee174](https://github.com/agent-of-empires/plugin-claude/commit/f2ee17414260494a6b140d2a447eaf15f0425488))
* **acp:** end the wait of a background Bash or Monitor when it ends ([#132](https://github.com/agent-of-empires/plugin-claude/issues/132)) ([952f8a5](https://github.com/agent-of-empires/plugin-claude/commit/952f8a5a3ab0151f7e7f9d598fc2ebe8d993b573))
* **acp:** open the load window for an unterminated final session/load ([#104](https://github.com/agent-of-empires/plugin-claude/issues/104)) ([dee0d16](https://github.com/agent-of-empires/plugin-claude/commit/dee0d168636cc9ceb0dd56a8a67aa3cf167835d6))
* **acp:** stop a long nested error message from blocking the proxy for seconds ([#94](https://github.com/agent-of-empires/plugin-claude/issues/94)) ([07b049b](https://github.com/agent-of-empires/plugin-claude/commit/07b049bf25aa972616058d059d565f486dd8f44c))
* emit one lifecycle row per workflow run ([#128](https://github.com/agent-of-empires/plugin-claude/issues/128)) ([ba73a76](https://github.com/agent-of-empires/plugin-claude/commit/ba73a76ef2a25fcac45e7fe036a388ab978e8959))
* **hooks:** allow Git merge and autosquash messages ([#129](https://github.com/agent-of-empires/plugin-claude/issues/129)) ([b01526b](https://github.com/agent-of-empires/plugin-claude/commit/b01526bd2754b79fbc3cbe9a08379e84cf657124))
* **lifecycle:** end the wait of a background task that a subagent started ([#138](https://github.com/agent-of-empires/plugin-claude/issues/138)) ([a29074c](https://github.com/agent-of-empires/plugin-claude/commit/a29074caf3be9d2f736363d49d10d9f206e36b99))
* **manifest:** treat detection and provider_versions as plugin-only in the fallback comparison ([#93](https://github.com/agent-of-empires/plugin-claude/issues/93)) ([aa43cde](https://github.com/agent-of-empires/plugin-claude/commit/aa43cdeac5a92880b2d889d6c29a8f87be840df6))
* **proxy-sdk:** annotate adapter tool_call and heartbeat frames in place ([#105](https://github.com/agent-of-empires/plugin-claude/issues/105)) ([f80af31](https://github.com/agent-of-empires/plugin-claude/commit/f80af31b6f3bd50d5f56677adc0f192aeb349791))
* **proxy-sdk:** follow-ups from [#41](https://github.com/agent-of-empires/plugin-claude/issues/41) (strip adapter _meta.aoe, wakeup.at, trace docs, test hardening) ([#54](https://github.com/agent-of-empires/plugin-claude/issues/54)) ([7434b1f](https://github.com/agent-of-empires/plugin-claude/commit/7434b1fb04acf425f4f2c401f5f798d3be31e52c))
* **proxy-sdk:** skip uncounted updates, track the last client line, deflake backpressure ([#101](https://github.com/agent-of-empires/plugin-claude/issues/101)) ([61923e5](https://github.com/agent-of-empires/plugin-claude/commit/61923e570f4576806b908e70e3992b34f91b590b))
* **proxy:** exit on a stuck worker and stop copying long lines ([#134](https://github.com/agent-of-empires/plugin-claude/issues/134)) ([89b15d1](https://github.com/agent-of-empires/plugin-claude/commit/89b15d1c913b7599d5b5517a6740f7e0838910eb))

## [0.3.0](https://github.com/agent-of-empires/plugin-claude/compare/v0.2.0...v0.3.0) (2026-12-18)


### Features

* **acp:** add claude proxy entrypoint and ACP takeover declaration ([#41](https://github.com/agent-of-empires/plugin-claude/issues/41)) ([e40e60c](https://github.com/agent-of-empires/plugin-claude/commit/e40e60c572dcfbd2121f1286f6af1422ef2addfa))

## [0.2.0](https://github.com/agent-of-empires/plugin-claude/compare/v0.1.0...v0.2.0) (2026-12-03)


### Features

* **proxy:** shared ACP proxy SDK (passthrough, write mutex, leases, hello, trace) ([#18](https://github.com/agent-of-empires/plugin-claude/issues/18)) ([d054676](https://github.com/agent-of-empires/plugin-claude/commit/d054676215e382b618598c45fb352ea65f03c392))

## [Unreleased]
