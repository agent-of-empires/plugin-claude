#[cfg(test)]
mod tests {
    use aoe_plugin_api::agent_integration::{
        AcpFailurePolicy, AgentHookFormat, AgentHookIdentityField, AgentHookStatus, AgentToolRole,
        AgentTrustLocation, AgentTrustSandbox, AgentTrustValue, AgentYoloDeclaration,
    };
    use aoe_plugin_api::PluginManifest;
    use std::collections::BTreeSet;

    const MANIFEST: &str = include_str!("../../../aoe-plugin.toml");
    const PIN: &str = include_str!("../../aoe-pin.toml");
    const CARGO_TOML: &str = include_str!("../Cargo.toml");
    const CASES: &str = include_str!("../../parity/cases.toml");

    fn pin_value(key: &str) -> String {
        let table: toml::Table = PIN.parse().expect("aoe-pin.toml must parse");
        table[key]
            .as_str()
            .unwrap_or_else(|| panic!("aoe-pin.toml needs a string `{key}`"))
            .to_string()
    }

    /// Compare the manifest's declared agent tools with the expected list.
    fn assert_declarations(manifest: &PluginManifest, expected_tools: &[&str]) {
        let mut actual: Vec<&str> = manifest
            .agent_integrations
            .iter()
            .map(|integration| integration.tool.as_str())
            .collect();
        let mut expected = expected_tools.to_vec();
        actual.sort_unstable();
        expected.sort_unstable();
        assert_eq!(actual, expected, "agent_integrations tools differ");
    }

    /// Cargo.toml and tests/aoe-pin.toml must name the same core commit.
    #[test]
    fn cargo_rev_matches_pin() {
        let rev = pin_value("rev");
        let cargo: toml::Table = CARGO_TOML.parse().expect("Cargo.toml must parse");
        let cargo_rev = cargo["dependencies"]["aoe-plugin-api"]["rev"]
            .as_str()
            .expect("Cargo.toml aoe-plugin-api needs a string `rev`");
        assert_eq!(
            cargo_rev, rev,
            "Cargo.toml aoe-plugin-api rev must equal the rev in tests/aoe-pin.toml"
        );
    }

    /// The manifest's `aoe_version` range must admit the pinned core version.
    #[test]
    fn aoe_version_admits_pinned_core() {
        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        let version = pin_value("version");
        if let Err(error) = manifest.host_compat(&version) {
            panic!("aoe_version must admit pinned core {version}: {error}");
        }
        assert!(
            manifest.host_compat("1.31.0").is_err(),
            "1.31.0 has no plugin API 75"
        );
    }

    /// The plugin takes over the bundled `claude` tool through an `acp` table.
    #[test]
    fn shipped_manifest_declares_claude_acp_takeover() {
        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        assert_declarations(&manifest, &["claude"]);
        let acp = manifest
            .agent_integrations
            .first()
            .expect("the manifest must declare the claude agent integration")
            .acp
            .as_ref()
            .expect("the claude tool needs an acp table");
        assert_eq!(acp.id, "claude");
        assert_eq!(acp.aliases, ["claude-code"]);
        assert_eq!(acp.failure_policy, AcpFailurePolicy::NeutralBoot);
        assert_eq!(acp.proxy.protocol_version, 2);
        assert_eq!(acp.proxy.primitive_schema_version, 4);
        assert!(manifest
            .capabilities
            .iter()
            .any(|cap| cap.as_str() == "acp.agent.provide"));
    }

    /// The plugin claims the `claude` terminal tool: launch, trust and hook data.
    #[test]
    fn shipped_manifest_declares_claude_launch_hooks_and_trust() {
        use AgentHookIdentityField::SessionId;
        use AgentHookStatus::{Idle, Running, Waiting};

        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        assert_declarations(&manifest, &["claude"]);
        let claude = manifest
            .agent_integrations
            .first()
            .expect("the manifest must declare the claude agent integration");
        assert_eq!(claude.command.as_deref(), Some("claude"));

        let launch = claude.launch.as_ref().expect("claude needs a launch table");
        assert_eq!(launch.oneshot_flag.as_deref(), Some("-p"));
        assert_eq!(
            launch.install_hint.as_deref(),
            Some("npm install -g @anthropic-ai/claude-code")
        );
        assert_eq!(launch.model_flag.as_deref(), Some("--model"));
        assert_eq!(launch.session_name_flag.as_deref(), Some("--name"));
        assert_eq!(launch.oneshot_cheap_model.as_deref(), Some("haiku"));
        assert_eq!(
            launch.instruction_flag.as_deref(),
            Some("--append-system-prompt {}")
        );
        assert_eq!(launch.send_keys_enter_delay_ms, Some(150));
        assert_eq!(
            launch.ready_markers,
            [
                "shift+tab to cycle",
                "manual mode on",
                "for shortcuts",
                "for agents"
            ]
        );
        assert_eq!(
            launch.yolo,
            Some(AgentYoloDeclaration::Flag {
                flag: "--dangerously-skip-permissions".to_string()
            })
        );
        assert_eq!(
            launch
                .container_env
                .get("CLAUDE_CONFIG_DIR")
                .map(String::as_str),
            Some("/root/.claude")
        );

        // Native replies are on: the companion extension publishes the prompt and answers its
        // reply file. The host refuses a reply_fallback alongside enabled native replies.
        assert!(claude.replies);
        assert!(claude.reply_fallback.is_none());

        let trust = claude.trust.as_ref().expect("claude needs a trust table");
        assert_eq!(trust.file, ".claude.json");
        assert_eq!(trust.location, AgentTrustLocation::ConfigDirOrHome);
        assert_eq!(
            trust.config_dir_env_var.as_deref(),
            Some("CLAUDE_CONFIG_DIR")
        );
        assert_eq!(trust.pointer, "/projects/{path}/hasTrustDialogAccepted");
        assert_eq!(trust.value, AgentTrustValue::Bool(true));
        assert_eq!(trust.sandbox, AgentTrustSandbox::Always);

        let hooks = claude.hooks.as_ref().expect("claude needs a hooks table");
        assert_eq!(hooks.format, AgentHookFormat::JsonSettings);
        assert_eq!(hooks.settings_rel_path, ".claude/settings.json");
        assert_eq!(
            hooks.config_dir_env_var.as_deref(),
            Some("CLAUDE_CONFIG_DIR")
        );
        let events: Vec<_> = hooks
            .events
            .iter()
            .map(|e| (e.event.as_str(), e.matcher.as_deref(), e.status))
            .collect();
        assert_eq!(
            events,
            [
                ("SessionStart", None, None),
                ("PreToolUse", None, Some(Running)),
                ("PostToolUse", Some("AskUserQuestion"), Some(Running)),
                ("UserPromptSubmit", None, Some(Running)),
                ("Stop", None, Some(Idle)),
                ("StopFailure", None, Some(Idle)),
                (
                    "Notification",
                    Some("permission_prompt|elicitation_dialog|agent_needs_input"),
                    Some(Waiting)
                ),
                (
                    "Notification",
                    Some("idle_prompt|agent_completed"),
                    Some(Idle)
                ),
                ("ElicitationResult", None, Some(Running)),
            ]
        );
        assert_eq!(hooks.events[0].identity_field, Some(SessionId));
        assert_eq!(hooks.events[3].identity_field, Some(SessionId));
        assert_eq!(hooks.events[1].waiting_tools, ["AskUserQuestion"]);
    }

    /// The plugin ships the Claude Code companion extension that publishes a pending permission
    /// prompt and answers the host's reply file, under ~/.claude/skills as a Claude Code plugin.
    #[test]
    fn shipped_manifest_declares_claude_companion_extension() {
        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        let claude = manifest
            .agent_integrations
            .first()
            .expect("the manifest must declare the claude agent integration");
        let extension = claude
            .extension
            .as_ref()
            .expect("claude needs a companion extension table");
        assert_eq!(extension.config_dir, ".claude");
        assert_eq!(
            extension.config_dir_env_var.as_deref(),
            Some("CLAUDE_CONFIG_DIR")
        );
        let files: Vec<(&str, &str)> = extension
            .files
            .iter()
            .map(|file| (file.source.as_str(), file.target.as_str()))
            .collect();
        assert_eq!(
            files,
            [
                (
                    "claude-extension/.claude-plugin/plugin.json",
                    "skills/agent-of-empires-claude/.claude-plugin/plugin.json"
                ),
                (
                    "claude-extension/hooks/hooks.json",
                    "skills/agent-of-empires-claude/hooks/hooks.json"
                ),
                (
                    "claude-extension/scripts/report.mjs",
                    "skills/agent-of-empires-claude/scripts/report.mjs"
                ),
                (
                    "claude-extension/scripts/permission-request.mjs",
                    "skills/agent-of-empires-claude/scripts/permission-request.mjs"
                ),
                (
                    "claude-extension/scripts/retire-report.mjs",
                    "skills/agent-of-empires-claude/scripts/retire-report.mjs"
                ),
            ]
        );
        // Every source the extension declares ships in the plugin tree.
        for file in &extension.files {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .join(&file.source);
            assert!(path.is_file(), "missing extension source {}", file.source);
        }
    }

    /// The plugin declares pane detection: native_or_pane with a bounded flat rule list.
    #[test]
    fn shipped_manifest_declares_pane_detection() {
        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        let claude = manifest
            .agent_integrations
            .first()
            .expect("the manifest must declare the claude agent integration");
        let detection = claude
            .detection
            .as_ref()
            .expect("claude needs a detection table");
        assert!(detection.mode.reads_pane());
        assert_eq!(claude.provider_versions, [">=1.0.0"]);
        let rules = detection.pane.as_deref().unwrap_or_default();
        assert!(!rules.is_empty() && rules.len() <= 32, "1 to 32 pane rules");
        assert!(manifest
            .capabilities
            .iter()
            .any(|cap| cap.as_str() == "session.integration"));
    }

    /// The profile carries core's Claude sign-in steps, startup hints and wording (core #7705).
    #[test]
    fn shipped_manifest_declares_claude_profile() {
        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        let profile = manifest
            .agent_integrations
            .first()
            .expect("the manifest must declare the claude agent integration")
            .profile
            .as_ref()
            .expect("the claude tool needs a profile table");
        assert_eq!(profile.use_agent_wording, Some(false));
        let sign_in = profile.sign_in.as_ref().expect("the profile needs sign_in");
        assert_eq!(sign_in.command, "claude auth login");
        assert_eq!(sign_in.api_key_env, "ANTHROPIC_API_KEY");
        assert_eq!(sign_in.sandbox_command, None);
        let matches: Vec<&str> = profile
            .startup_error_hints
            .iter()
            .map(|hint| hint.pattern.as_str())
            .collect();
        assert_eq!(
            matches,
            [
                "native binary failed to launch",
                "exists but failed to launch"
            ]
        );
        assert!(profile.startup_banner.is_some());
        // A declared profile replaces core's Claude profile, so its presentation fields must be kept.
        assert_eq!(profile.parent_meta_namespaces, ["claudeCode"]);
        assert!(profile.supports_exit_plan_mode && profile.supports_subagents && profile.todos);
        // A declared header table replaces core's, so core's titles must be kept.
        let headers = &profile.tool_presentations;
        let titles: Vec<&str> = headers.keys().map(String::as_str).collect();
        assert_eq!(
            titles,
            [
                "CronCreate",
                "CronDelete",
                "CronList",
                "Monitor",
                "ScheduleWakeup",
                "SendMessage",
                "TaskStop",
                "TodoWrite",
                "ToolSearch",
                "Workflow",
                "advisor"
            ]
        );
        assert_eq!(headers["advisor"].icon.as_deref(), Some("sparkles"));
        assert_eq!(headers["advisor"].label.as_deref(), Some("Advisor"));
        assert_eq!(headers["TodoWrite"].role, Some(AgentToolRole::TodoList));
        assert_eq!(headers["Workflow"].role, Some(AgentToolRole::Workflow));
        assert_eq!(headers["ScheduleWakeup"].omit_args, ["prompt"]);
    }

    /// The built launcher cannot be asserted here; the path must stay plugin-relative.
    #[test]
    fn proxy_command_is_plugin_relative() {
        let manifest: PluginManifest = toml::from_str(MANIFEST).expect("manifest must parse");
        let acp = manifest
            .agent_integrations
            .first()
            .expect("the manifest must declare the claude agent integration")
            .acp
            .as_ref()
            .expect("the claude tool needs an acp table");
        let command = acp.proxy.command.as_str();
        assert!(!command.starts_with('/'), "proxy command must be relative");
        assert!(
            command.split('/').all(|part| part != ".."),
            "proxy command must not contain `..`"
        );
        assert_eq!(command, ".aoe-build/node/bin/claude-proxy");
    }

    /// Read `assets/agents/claude.toml` from the pinned core checkout cargo fetched for `aoe-plugin-api`.
    fn pinned_fallback() -> String {
        let rev = pin_value("rev");
        let cargo_home = std::env::var_os("CARGO_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| std::path::Path::new(&h).join(".cargo")))
            .expect("CARGO_HOME or HOME must be set");
        let checkouts = cargo_home.join("git/checkouts");
        for repo in std::fs::read_dir(&checkouts).expect("cargo git checkouts dir must exist") {
            let repo = repo.unwrap().path();
            if !repo
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("agent-of-empires-")
            {
                continue;
            }
            for dir in std::fs::read_dir(&repo).unwrap() {
                let dir = dir.unwrap().path();
                let short = dir.file_name().unwrap().to_string_lossy().into_owned();
                if rev.starts_with(&short) {
                    return std::fs::read_to_string(dir.join("assets/agents/claude.toml"))
                        .expect("pinned core must ship assets/agents/claude.toml");
                }
            }
        }
        panic!("no cargo checkout of agent-of-empires at {rev} under {checkouts:?}");
    }

    /// Remove the dotted `path` (for example `launch.resume_command`) from `table`.
    fn remove_path(table: &mut toml::Table, path: &str) -> bool {
        match path.split_once('.') {
            Some((head, rest)) => table
                .get_mut(head)
                .and_then(toml::Value::as_table_mut)
                .is_some_and(|inner| remove_path(inner, rest)),
            None => table.remove(path).is_some(),
        }
    }

    /// The plugin's `claude` entry must equal core's offline fallback at the pin, except the
    /// listed fields. While the plugin claims the tool, its values replace the fallback.
    #[test]
    fn claude_entry_matches_pinned_core_fallback() {
        // Declared by the plugin only: the ACP takeover, the client profile, the pane detection
        // rules (core keeps them in detect/claude.toml, not in the agent fallback) and the
        // provider version range (the fallback has none).
        const PLUGIN_ONLY: &[&str] = &[
            "acp",
            "profile",
            "detection",
            "provider_versions",
            "extension",
        ];
        // Declared by the fallback only: the plugin does not declare them yet
        // (managed argv, sandbox mounts, store; tracked in #3, #4 and #12).
        // Drop an entry when it lands. `reply_fallback` is here because native replies refuse it.
        const FALLBACK_ONLY: &[&str] = &["launch.managed_argv", "sandbox_mounts", "reply_fallback"];
        let entry = |text: &str| -> toml::Table {
            let manifest: PluginManifest = toml::from_str(text).expect("manifest must parse");
            assert_declarations(&manifest, &["claude"]);
            toml::Value::try_from(&manifest.agent_integrations[0])
                .expect("entry must serialize")
                .try_into()
                .expect("entry must be a table")
        };
        let mut plugin = entry(MANIFEST);
        let mut fallback = entry(&pinned_fallback());
        // Bool fields serialize in both entries: the plugin enables native replies while the
        // pinned fallback still leaves them off.
        assert_eq!(plugin.remove("replies"), Some(toml::Value::Boolean(true)));
        assert_eq!(
            fallback.remove("replies"),
            Some(toml::Value::Boolean(false))
        );
        for path in PLUGIN_ONLY {
            assert!(
                remove_path(&mut plugin, path),
                "PLUGIN_ONLY lists `{path}` but the plugin entry no longer declares it"
            );
            assert!(
                !remove_path(&mut fallback, path),
                "the pinned fallback now declares `{path}`; drop it from PLUGIN_ONLY"
            );
        }
        for path in FALLBACK_ONLY {
            assert!(
                remove_path(&mut fallback, path),
                "FALLBACK_ONLY lists `{path}` but the pinned fallback no longer declares it"
            );
            assert!(
                !remove_path(&mut plugin, path),
                "the plugin now declares `{path}`; drop it from FALLBACK_ONLY"
            );
        }
        assert_eq!(
            plugin, fallback,
            "plugin claude entry drifted from the pinned core fallback"
        );
    }

    /// A manifest that lacks an expected tool must fail the declaration check.
    #[test]
    #[should_panic(expected = "agent_integrations tools differ")]
    fn missing_declaration_is_detected() {
        let manifest: PluginManifest = toml::from_str(
            r#"
id = "agent-of-empires.synthetic"
name = "Synthetic"
version = "0.1.0"
api_version = 25
capabilities = ["session.integration"]

[[agent_integrations]]
tool = "present"
command = "present"
provider_versions = [">=1.0.0"]
"#,
        )
        .expect("synthetic manifest must parse");
        manifest
            .validate()
            .expect("synthetic manifest must validate");
        assert_declarations(&manifest, &["present"]);
        assert_declarations(&manifest, &["present", "absent"]);
    }

    #[test]
    fn parity_cases_are_well_formed() {
        let table: toml::Table = CASES.parse().expect("cases.toml must parse");
        let cases = table["case"]
            .as_array()
            .expect("cases.toml needs [[case]] rows");
        let ids: Vec<&str> = cases
            .iter()
            .map(|case| case["id"].as_str().expect("case id must be a string"))
            .collect();
        let expected: BTreeSet<String> = (2..=18).chain(21..=53).map(|n| format!("T{n}")).collect();
        let actual: BTreeSet<String> = ids.iter().map(|id| id.to_string()).collect();
        assert_eq!(ids.len(), 50, "expected 50 rows");
        assert_eq!(
            actual, expected,
            "case ids must be exactly T2..T18 and T21..T53"
        );
        for case in cases {
            let id = case["id"].as_str().unwrap();
            let status = case["status"]
                .as_str()
                .expect("case status must be a string");
            assert!(
                ["pending", "active"].contains(&status),
                "{id}: bad status {status}"
            );
            let owner = case["owner"]
                .as_integer()
                .expect("case owner must be an integer");
            assert!([2, 3, 4].contains(&owner), "{id}: bad owner {owner}");
        }
    }

    /// The shipped manifest must validate cleanly against the pinned host.
    #[test]
    fn manifest_validates_against_pinned_host() {
        let manifest: PluginManifest = toml::from_str(MANIFEST)
            .expect("plugin manifest must parse against the pinned AoE schema");
        if let Err(error) = manifest.validate() {
            panic!("the manifest must validate against the pinned host: {error:?}");
        }
        assert_eq!(manifest.api_version, 75);
        assert_eq!(manifest.id.to_string(), "agent-of-empires.claude");
        assert!(manifest.commands.is_empty());
        assert!(manifest.settings.is_empty());
        assert!(manifest.ui.is_empty());
        assert!(manifest
            .capabilities
            .iter()
            .any(|cap| cap.as_str() == "runtime.worker"));
    }
}
