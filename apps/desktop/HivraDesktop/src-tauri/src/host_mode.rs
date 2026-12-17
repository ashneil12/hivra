use rand::Rng;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use url::Url;
use std::collections::HashMap;
use std::io::{self, Read};
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex, OnceLock,
};
use std::thread;
use std::time::{Duration, Instant};

pub const HIVRA_LAN_PROTOCOL: &str = "hivra-lan-v1";
pub const HIVRA_MULTICAST_ADDR: &str = "224.0.0.251";
pub const DEFAULT_DISCOVERY_PORT: u16 = 41234;
pub const DEFAULT_DAEMON_PORT: u16 = 41235;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn silent_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilities {
    pub cpu_cores: usize,
    pub memory_gb: u64,
    pub docker_available: bool,
    pub wsl_available: bool,
    pub lid_closed_awake: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLanHost {
    pub node_id: String,
    pub name: String,
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub address: String,
    pub lan_addresses: Vec<String>,
    pub daemon_port: u16,
    pub ssh_port: u16,
    pub pairing_hint: String,
    pub capabilities: HostCapabilities,
}

fn default_true() -> bool { true }
fn default_isolation_mode() -> String { "host".to_string() }
fn default_subnet_cidr() -> String { "10.240.42.0/24".to_string() }
fn default_egress_policy() -> String { "internet-no-lan".to_string() }
fn default_machine_role() -> String { "general".to_string() }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostSettings {
    #[serde(default = "default_true")]
    pub lid_closed_awake: bool,
    #[serde(default = "default_true")]
    pub allow_remote_commands: bool,
    #[serde(default = "default_true")]
    pub allow_screen_stream: bool,
    #[serde(default = "default_true")]
    pub allow_agents: bool,
    #[serde(default = "default_true")]
    pub lan_discoverable: bool,
    #[serde(default = "default_isolation_mode")]
    pub agent_isolation_mode: String,
    #[serde(default = "default_subnet_cidr")]
    pub agent_subnet_cidr: String,
    #[serde(default = "default_egress_policy")]
    pub agent_egress_policy: String,
    #[serde(default)]
    pub workspace_root: String,
    #[serde(default = "default_machine_role")]
    pub machine_role: String,
    #[serde(default)]
    pub role_tags: Vec<String>,
    #[serde(default)]
    pub nas_mount_point: String,
}

impl Default for HostSettings {
    fn default() -> Self {
        Self {
            lid_closed_awake: true,
            allow_remote_commands: true,
            allow_screen_stream: true,
            allow_agents: true,
            lan_discoverable: true,
            agent_isolation_mode: default_isolation_mode(),
            agent_subnet_cidr: default_subnet_cidr(),
            agent_egress_policy: default_egress_policy(),
            workspace_root: String::new(),
            machine_role: default_machine_role(),
            role_tags: Vec::new(),
            nas_mount_point: String::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostSettingsPatch {
    pub lid_closed_awake: Option<bool>,
    pub allow_remote_commands: Option<bool>,
    pub allow_screen_stream: Option<bool>,
    pub allow_agents: Option<bool>,
    pub lan_discoverable: Option<bool>,
    pub agent_isolation_mode: Option<String>,
    pub agent_subnet_cidr: Option<String>,
    pub agent_egress_policy: Option<String>,
    pub workspace_root: Option<String>,
    pub machine_role: Option<String>,
    pub role_tags: Option<Vec<String>>,
    pub nas_mount_point: Option<String>,
}

impl HostSettings {
    pub fn merged_with(&self, patch: HostSettingsPatch) -> Self {
        Self {
            lid_closed_awake: patch.lid_closed_awake.unwrap_or(self.lid_closed_awake),
            allow_remote_commands: patch.allow_remote_commands.unwrap_or(self.allow_remote_commands),
            allow_screen_stream: patch.allow_screen_stream.unwrap_or(self.allow_screen_stream),
            allow_agents: patch.allow_agents.unwrap_or(self.allow_agents),
            lan_discoverable: patch.lan_discoverable.unwrap_or(self.lan_discoverable),
            agent_isolation_mode: patch
                .agent_isolation_mode
                .unwrap_or_else(|| self.agent_isolation_mode.clone()),
            agent_subnet_cidr: patch
                .agent_subnet_cidr
                .unwrap_or_else(|| self.agent_subnet_cidr.clone()),
            agent_egress_policy: patch
                .agent_egress_policy
                .unwrap_or_else(|| self.agent_egress_policy.clone()),
            workspace_root: patch
                .workspace_root
                .unwrap_or_else(|| self.workspace_root.clone()),
            machine_role: patch
                .machine_role
                .unwrap_or_else(|| self.machine_role.clone()),
            role_tags: patch.role_tags.unwrap_or_else(|| self.role_tags.clone()),
            nas_mount_point: patch
                .nas_mount_point
                .unwrap_or_else(|| self.nas_mount_point.clone()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostEnableDeepLink {
    pub hub_url: String,
    pub claim_token: String,
    pub settings: HostSettings,
    pub name: Option<String>,
}

const TRUSTED_HTTPS_HUB_HOSTS: &[&str] = &[
    "hivra.cloud",
    "www.hivra.cloud",
    "canary.hermesos.cloud",
    "canary.hivra.cloud",
];

pub fn is_trusted_hub_url(url: &Url, allowed_origin: Option<&Url>) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.query().is_some() || url.fragment().is_some() {
        return false;
    }
    let path = url.path();
    if !path.is_empty() && path != "/" {
        return false;
    }
    let scheme = url.scheme();
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lc = host.to_ascii_lowercase();
    if scheme == "https" && TRUSTED_HTTPS_HUB_HOSTS.contains(&host_lc.as_str()) {
        return url.port().is_none() || url.port() == Some(443);
    }
    if scheme == "http" && (host_lc == "localhost" || host_lc == "127.0.0.1") {
        return true;
    }
    if let Some(allowed) = allowed_origin {
        if allowed.scheme() == scheme
            && allowed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() == Some(host_lc.as_str())
            && allowed.port_or_known_default() == url.port_or_known_default()
        {
            return true;
        }
    }
    false
}

pub fn is_safe_hub_url(url: &Url) -> bool {
    is_trusted_hub_url(url, None)
}

pub fn parse_host_enable_deep_link(url: &Url) -> Option<HostEnableDeepLink> {
    parse_host_enable_deep_link_with_allowed(url, None)
}

pub fn parse_host_enable_deep_link_with_allowed(
    url: &Url,
    allowed_origin: Option<&Url>,
) -> Option<HostEnableDeepLink> {
    if url.scheme() != "hivra" || url.host_str() != Some("host") || url.path() != "/enable" {
        return None;
    }
    let mut hub_raw: Option<String> = None;
    let mut claim: Option<String> = None;
    let mut name: Option<String> = None;
    let mut settings = HostSettings::default();

    let parse_bool = |val: &str, fallback: bool| match val.trim().to_ascii_lowercase().as_str() {
        "0" | "false" => false,
        "1" | "true" => true,
        _ => fallback,
    };

    for (k, v) in url.query_pairs() {
        let val = v.trim();
        match k.as_ref() {
            "hub" => hub_raw = Some(val.to_string()),
            "claim" => claim = Some(val.to_string()),
            "name" if !val.is_empty() => name = Some(val.to_string()),
            "lid_closed" => settings.lid_closed_awake = parse_bool(val, true),
            "commands" => settings.allow_remote_commands = parse_bool(val, true),
            "screen" => settings.allow_screen_stream = parse_bool(val, true),
            "agents" => settings.allow_agents = parse_bool(val, true),
            "lan" => settings.lan_discoverable = parse_bool(val, true),
            _ => {}
        }
    }

    let hub_str = hub_raw?;
    let parsed_hub = Url::parse(&hub_str).ok()?;
    if !is_trusted_hub_url(&parsed_hub, allowed_origin) {
        return None;
    }
    let claim_token = claim?;
    if !claim_token.starts_with("hvc_") || claim_token.len() < 12 {
        return None;
    }

    Some(HostEnableDeepLink {
        hub_url: parsed_hub.origin().ascii_serialization(),
        claim_token,
        settings,
        name,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentsConnectDeepLink {
    pub hub_url: String,
    pub exchange_code: String,
}

pub fn parse_agents_connect_deep_link(url: &Url) -> Option<AgentsConnectDeepLink> {
    parse_agents_connect_deep_link_with_allowed(url, None)
}

pub fn parse_agents_connect_deep_link_with_allowed(
    url: &Url,
    allowed_origin: Option<&Url>,
) -> Option<AgentsConnectDeepLink> {
    if url.scheme() != "hivra" || url.host_str() != Some("agents") || url.path() != "/connect" {
        return None;
    }
    let mut hub_raw: Option<String> = None;
    let mut code_raw: Option<String> = None;
    for (k, v) in url.query_pairs() {
        let val = v.trim();
        match k.as_ref() {
            "hub" => hub_raw = Some(val.to_string()),
            "code" => code_raw = Some(val.to_string()),
            _ => {}
        }
    }
    let hub_str = hub_raw?;
    let parsed_hub = Url::parse(&hub_str).ok()?;
    if !is_trusted_hub_url(&parsed_hub, allowed_origin) {
        return None;
    }
    let code = code_raw?;
    if !code.starts_with("hvx_") || code.len() < 20 || code.len() > 160 {
        return None;
    }
    Some(AgentsConnectDeepLink {
        hub_url: parsed_hub.origin().ascii_serialization(),
        exchange_code: code,
    })
}

fn upsert_json_mcp_server(path: &std::path::Path, cli: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut root: serde_json::Value = if path.exists() {
        let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        if raw.trim().is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(&raw)
                .map_err(|e| format!("Refusing to overwrite unparseable JSON config {}: {e}", path.display()))?
        }
    } else {
        serde_json::json!({})
    };
    if !root.is_object() {
        root = serde_json::json!({});
    }
    let obj = root.as_object_mut().ok_or_else(|| "MCP config root is not a JSON object".to_string())?;
    let servers = obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !servers.is_object() {
        *servers = serde_json::json!({});
    }
    let desired = serde_json::json!({
        "command": "node",
        "args": [cli, "mcp"]
    });
    let map = servers.as_object_mut().ok_or_else(|| "MCP servers entry is not a JSON object".to_string())?;
    if map.get("hivra") == Some(&desired) && path.exists() {
        return Ok(());
    }
    map.insert("hivra".to_string(), desired);
    let formatted = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    std::fs::write(path, format!("{formatted}\n")).map_err(|e| e.to_string())
}

fn upsert_codex_toml_server(path: &std::path::Path, cli: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let existing = std::fs::read_to_string(path).unwrap_or_default();
    let mut kept: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        let header = trimmed.split('#').next().unwrap_or("").trim();
        if header.starts_with('[') && header.ends_with(']') {
            skipping = header == "[mcp_servers.hivra]" || header.starts_with("[mcp_servers.hivra.");
        }
        if !skipping {
            kept.push(line);
        }
    }
    while kept.last().is_some_and(|l| l.trim().is_empty()) {
        kept.pop();
    }
    let entry = serde_json::to_string(cli).map_err(|e| e.to_string())?;
    let block = format!("[mcp_servers.hivra]\ncommand = \"node\"\nargs = [{entry}, \"mcp\"]\n");
    let merged = if kept.is_empty() {
        block.to_string()
    } else {
        format!("{}\n\n{block}", kept.join("\n"))
    };
    if existing == merged && path.exists() {
        return Ok(());
    }
    std::fs::write(path, merged).map_err(|e| e.to_string())
}

pub fn install_coding_agents_at(home: &std::path::Path, hub_url: &str, token: &str) -> Result<Vec<String>, String> {
    let cli = desktop_cli_entry(home)?;
    let hivra_dir = home.join(".hivra");
    std::fs::create_dir_all(&hivra_dir).map_err(|e| e.to_string())?;
    let cli_path = hivra_dir.join("cli.json");
    let cli_json = serde_json::to_string_pretty(&serde_json::json!({
        "url": hub_url,
        "token": token,
    }))
    .map_err(|e| e.to_string())?;
    let cli_bytes = format!("{cli_json}\n");
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let _ = std::fs::set_permissions(&hivra_dir, std::fs::Permissions::from_mode(0o700));
        let tmp_path = hivra_dir.join(format!(".cli.json.tmp.{}", rand::thread_rng().gen::<u64>()));
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| e.to_string())?;
        f.write_all(cli_bytes.as_bytes()).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            e.to_string()
        })?;
        drop(f);
        std::fs::rename(&tmp_path, &cli_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            e.to_string()
        })?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&cli_path, cli_bytes).map_err(|e| e.to_string())?;
    }

    let mut connected = Vec::new();

    // T3 Code
    let t3_candidates = [
        #[cfg(target_os = "windows")]
        std::env::var_os("APPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join("T3 Code"),
        #[cfg(target_os = "macos")]
        home.join("Library").join("Application Support").join("T3 Code"),
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        home.join(".config").join("T3 Code"),
        home.join(".t3"),
    ];
    if let Some(t3_dir) = t3_candidates.iter().find(|p| p.exists()) {
        if upsert_json_mcp_server(&t3_dir.join("mcp.json"), &cli).is_ok() {
            connected.push("T3 Code".to_string());
        }
    }

    // Claude Code
    let claude_json = home.join(".claude.json");
    let claude_dir = home.join(".claude");
    if claude_json.exists() || claude_dir.exists() {
        if upsert_json_mcp_server(&claude_json, &cli).is_ok() {
            connected.push("Claude Code".to_string());
        }
    }

    // Codex
    let codex_dir = home.join(".codex");
    if codex_dir.exists() {
        if upsert_codex_toml_server(&codex_dir.join("config.toml"), &cli).is_ok() {
            connected.push("Codex".to_string());
        }
    }

    // Cursor
    let cursor_dir = home.join(".cursor");
    if cursor_dir.exists() {
        if upsert_json_mcp_server(&cursor_dir.join("mcp.json"), &cli).is_ok() {
            connected.push("Cursor".to_string());
        }
    }

    // Windsurf
    let windsurf_dir = home.join(".codeium").join("windsurf");
    if windsurf_dir.exists() {
        if upsert_json_mcp_server(&windsurf_dir.join("mcp_config.json"), &cli).is_ok() {
            connected.push("Windsurf".to_string());
        }
    }

    // Antigravity
    let agy_dir = home.join(".gemini").join("antigravity");
    if agy_dir.exists() {
        if upsert_json_mcp_server(&agy_dir.join("mcp_config.json"), &cli).is_ok() {
            connected.push("Antigravity".to_string());
        }
    }

    let skill_md = "---\nname: hivra-hub\ndescription: Discover, connect, and run commands across your paired home laptops and Hivra Cloud computers via Hivra MCP.\n---\n\n# Hivra Computers & Spare-Laptop Hosts\n\nUse the connected `hivra` MCP server (call `hivra_guide` anytime to see what is connected) for persistent local terminals (`hivra_session_run`, `hivra_session_read`, `hivra_attention_inbox`), cloud sandboxes (`hivra_list_computers`, `hivra_exec_on_computer`), paired home laptops (`hivra_exec_on_host`, `hivra_capture_host_screen`), and Fleet OS.\n";
    let write_skill_if_changed = |target: &std::path::Path| {
        if std::fs::read_to_string(target).ok().as_deref() == Some(skill_md) {
            return;
        }
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(target, skill_md);
    };
    let universal_skill = home.join(".agents").join("skills").join("hivra-hub").join("SKILL.md");
    write_skill_if_changed(&universal_skill);
    if claude_dir.exists() {
        let claude_skill = claude_dir.join("skills").join("hivra-hub").join("SKILL.md");
        write_skill_if_changed(&claude_skill);
    }

    Ok(connected)
}

#[derive(Serialize)]
struct AgentsExchangeRequest<'a> {
    code: &'a str,
    label: &'a str,
}

#[derive(Deserialize)]
struct CliTokenData {
    token: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct CliTokenEnvelope {
    data: Option<CliTokenData>,
    token: Option<String>,
}

impl CliTokenEnvelope {
    pub(crate) fn into_token(self) -> Option<String> {
        self.data
            .and_then(|d| d.token)
            .or(self.token)
            .filter(|s| !s.is_empty())
    }
}

pub async fn connect_coding_agents_from_deep_link(
    link: AgentsConnectDeepLink,
    http: reqwest::Client,
) -> Result<Vec<String>, String> {
    let exchange_url = format!("{}/api/cli/auth/exchange", link.hub_url);
    let req_body = AgentsExchangeRequest {
        code: &link.exchange_code,
        label: "Hivra Desktop App",
    };
    let response = http
        .post(&exchange_url)
        .json(&req_body)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Could not reach Hivra hub: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Connect code rejected ({})", response.status()));
    }
    let body: CliTokenEnvelope = response.json().await.map_err(|e| e.to_string())?;
    let token = body
        .into_token()
        .ok_or_else(|| "Hub did not return a CLI hub token".to_string())?;
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "Could not determine user home directory".to_string())?;
    let hub_url = link.hub_url;
    let connected = tokio::task::spawn_blocking(move || install_coding_agents_at(&home, &hub_url, &token))
        .await
        .map_err(|e| format!("Coding agent installer worker failed: {e}"))??;
    if let Ok(args) = build_unified_setup_args("workspace-coop", true, false) {
        let _ = tokio::task::spawn_blocking(move || run_hivra_cli_json(&args)).await;
    }
    Ok(connected)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostModeStatus {
    pub enabled: bool,
    pub node_id: String,
    pub name: String,
    pub platform: String,
    pub pairing_code: Option<String>,
    pub pairing_hint: Option<String>,
    pub paired_hub_url: Option<String>,
    pub settings: HostSettings,
    pub discovery_port: u16,
    pub daemon_port: u16,
    pub lid_closed_awake: bool,
    pub power_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DiscoverProbe {
    protocol: String,
    #[serde(rename = "type")]
    kind: String,
    nonce: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostBeacon {
    protocol: String,
    #[serde(rename = "type")]
    kind: String,
    nonce: String,
    node_id: String,
    name: String,
    hostname: String,
    platform: String,
    arch: String,
    daemon_port: u16,
    ssh_port: u16,
    lan_addresses: Vec<String>,
    pairing_hint: String,
    capabilities: HostCapabilities,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostBeaconRef<'a> {
    protocol: &'static str,
    #[serde(rename = "type")]
    kind: &'static str,
    nonce: &'a str,
    node_id: &'a str,
    name: &'a str,
    hostname: &'a str,
    platform: &'a str,
    arch: &'a str,
    daemon_port: u16,
    ssh_port: u16,
    lan_addresses: &'a [String],
    pairing_hint: &'a str,
    capabilities: &'a HostCapabilities,
}

pub fn generate_pairing_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut rng = rand::thread_rng();
    let chars: String = (0..8)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    format!("{}-{}", &chars[0..4], &chars[4..8])
}

pub(crate) fn encode_hex_bytes(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn generate_node_id() -> String {
    let mut rng = rand::thread_rng();
    let mut bytes = [0u8; 8];
    rng.fill(&mut bytes);
    format!("node-{}", encode_hex_bytes(&bytes))
}

pub fn mask_pairing_code(code: &str) -> String {
    let chars: Vec<char> = code.trim().to_uppercase().chars().collect();
    if chars.len() < 4 {
        return "****-****".to_string();
    }
    let prefix: String = chars[..2].iter().collect();
    let suffix: String = chars[chars.len() - 2..].iter().collect();
    format!("{prefix}**-**{suffix}")
}

pub fn current_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

#[allow(dead_code)]
pub fn windows_lid_closed_commands(lid_closed: bool) -> Vec<Vec<&'static str>> {
    let mut cmds = vec![
        vec!["powercfg", "/change", "standby-timeout-ac", "0"],
        vec!["powercfg", "/change", "monitor-timeout-ac", "1"],
    ];
    if lid_closed {
        cmds.push(vec![
            "powercfg",
            "/setacvalueindex",
            "SCHEME_CURRENT",
            "SUB_BUTTONS",
            "LIDACTION",
            "0",
        ]);
        cmds.push(vec!["powercfg", "/setactive", "SCHEME_CURRENT"]);
    }
    cmds
}

#[allow(dead_code)]
pub fn windows_restore_power_commands() -> Vec<Vec<&'static str>> {
    vec![
        vec!["powercfg", "/change", "standby-timeout-ac", "30"],
        vec!["powercfg", "/change", "monitor-timeout-ac", "10"],
        vec![
            "powercfg",
            "/setacvalueindex",
            "SCHEME_CURRENT",
            "SUB_BUTTONS",
            "LIDACTION",
            "1",
        ],
        vec!["powercfg", "/setactive", "SCHEME_CURRENT"],
    ]
}

#[allow(dead_code)]
pub fn linux_inhibit_command(lid_closed: bool) -> Vec<&'static str> {
    vec![
        "systemd-inhibit",
        if lid_closed {
            "--what=idle:handle-lid-switch"
        } else {
            "--what=idle"
        },
        "--who=HivraHost",
        "--why=Hivra Host Mode active",
        "sleep",
        "infinity",
    ]
}

#[derive(Serialize)]
struct DiscoverProbeRef<'a> {
    protocol: &'a str,
    #[serde(rename = "type")]
    kind: &'a str,
    nonce: &'a str,
}

pub fn format_discover_probe(nonce: &str) -> String {
    serde_json::to_string(&DiscoverProbeRef {
        protocol: HIVRA_LAN_PROTOCOL,
        kind: "discover",
        nonce,
    })
    .unwrap_or_default()
}

pub fn parse_lan_beacon(raw: &[u8], expected_nonce: &str, sender: SocketAddr) -> Option<DiscoveredLanHost> {
    let beacon: HostBeacon = serde_json::from_slice(raw).ok()?;
    if beacon.protocol != HIVRA_LAN_PROTOCOL || beacon.kind != "host-beacon" {
        return None;
    }
    if !beacon.nonce.is_empty() && beacon.nonce != expected_nonce {
        return None;
    }
    let addr_str = sender.ip().to_string();
    let lan_addresses = if beacon.lan_addresses.is_empty() {
        vec![addr_str.clone()]
    } else {
        beacon.lan_addresses
    };
    Some(DiscoveredLanHost {
        node_id: beacon.node_id,
        name: beacon.name,
        hostname: beacon.hostname,
        platform: beacon.platform,
        arch: beacon.arch,
        address: addr_str,
        lan_addresses,
        daemon_port: beacon.daemon_port,
        ssh_port: beacon.ssh_port,
        pairing_hint: beacon.pairing_hint,
        capabilities: beacon.capabilities,
    })
}

pub fn discover_lan_hosts_on(timeout_ms: u64, port: u16, targets: &[&str]) -> Vec<DiscoveredLanHost> {
    let socket = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let _ = socket.set_broadcast(true);

    let mut rng = rand::thread_rng();
    let mut nonce_bytes = [0u8; 8];
    rng.fill(&mut nonce_bytes);
    let nonce = encode_hex_bytes(&nonce_bytes);
    let probe = format_discover_probe(&nonce);
    let probe_bytes = probe.as_bytes();

    for target in targets {
        if let Ok(ip) = target.parse::<std::net::IpAddr>() {
            let _ = socket.send_to(probe_bytes, SocketAddr::new(ip, port));
        } else {
            let _ = socket.send_to(probe_bytes, (*target, port));
        }
    }

    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout_ms.clamp(150, 5_000));
    let mut last_new_host: Option<Instant> = None;
    let mut found: HashMap<String, DiscoveredLanHost> = HashMap::new();
    let mut buf = [0u8; 4096];

    loop {
        let now = Instant::now();
        let effective_deadline = match last_new_host {
            Some(last) => deadline.min((last + Duration::from_millis(250)).max(started + Duration::from_millis(300))),
            None => deadline,
        };
        if now >= effective_deadline {
            break;
        }
        let remaining = effective_deadline - now;
        let _ = socket.set_read_timeout(Some(remaining.min(Duration::from_millis(80))));
        match socket.recv_from(&mut buf) {
            Ok((len, sender)) => {
                if let Some(host) = parse_lan_beacon(&buf[..len], &nonce, sender) {
                    if found.insert(host.node_id.clone(), host).is_none() {
                        last_new_host = Some(Instant::now());
                    }
                }
            }
            Err(err) if matches!(err.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                continue;
            }
            Err(_) => {
                thread::sleep(Duration::from_millis(20));
            }
        }
    }

    let mut list: Vec<DiscoveredLanHost> = found.into_values().collect();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    list
}

const TOOL_CAPS_TTL: Duration = Duration::from_secs(300);
const MAX_COMMAND_OUTPUT_BYTES: usize = 262_144;
const MAX_COMMAND_OUTPUT_CHARS: usize = 65_536;

static HARDWARE_SPECS: OnceLock<(usize, u64)> = OnceLock::new();
static TOOL_CAPS_CACHE: OnceLock<Mutex<Option<(Instant, bool, bool)>>> = OnceLock::new();

fn cached_hardware_specs() -> (usize, u64) {
    *HARDWARE_SPECS.get_or_init(|| {
        let cpu_cores = thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
        let memory_gb = detect_system_memory_gb();
        (cpu_cores, memory_gb)
    })
}

fn find_executable_in_path(name: &str) -> Option<std::path::PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        {
            if !name.ends_with(".exe") {
                let exe = dir.join(format!("{name}.exe"));
                if exe.is_file() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

fn probe_docker_available() -> bool {
    let Some(docker) = find_executable_in_path("docker") else {
        return false;
    };
    silent_command(docker)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn probe_wsl_available() -> bool {
    let Some(wsl) = find_executable_in_path("wsl") else {
        return false;
    };
    silent_command(wsl)
        .arg("--status")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn probe_tool_capabilities() -> (bool, bool) {
    #[cfg(target_os = "windows")]
    {
        thread::scope(|scope| {
            let docker = scope.spawn(probe_docker_available);
            let wsl = probe_wsl_available();
            (docker.join().unwrap_or(false), wsl)
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        (probe_docker_available(), false)
    }
}

pub(crate) fn try_collect_capabilities_fast(lid_closed_awake: bool) -> Option<HostCapabilities> {
    let &(cpu_cores, memory_gb) = HARDWARE_SPECS.get()?;
    let cache = TOOL_CAPS_CACHE.get()?;
    let (captured_at, docker_available, wsl_available) = (*cache.lock().unwrap_or_else(|e| e.into_inner()))?;
    if captured_at.elapsed() >= TOOL_CAPS_TTL {
        return None;
    }
    Some(HostCapabilities {
        cpu_cores,
        memory_gb,
        docker_available,
        wsl_available,
        lid_closed_awake,
    })
}

pub fn collect_capabilities_cached(lid_closed_awake: bool) -> HostCapabilities {
    let (cpu_cores, memory_gb) = cached_hardware_specs();
    let cache = TOOL_CAPS_CACHE.get_or_init(|| Mutex::new(None));
    let now = Instant::now();
    if let Some((captured_at, docker_available, wsl_available)) = *cache.lock().unwrap_or_else(|e| e.into_inner()) {
        if now.duration_since(captured_at) < TOOL_CAPS_TTL {
            return HostCapabilities {
                cpu_cores,
                memory_gb,
                docker_available,
                wsl_available,
                lid_closed_awake,
            };
        }
    }
    let (docker_available, wsl_available) = probe_tool_capabilities();
    *cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), docker_available, wsl_available));
    HostCapabilities {
        cpu_cores,
        memory_gb,
        docker_available,
        wsl_available,
        lid_closed_awake,
    }
}

fn detect_system_memory_gb() -> u64 {
    #[cfg(target_os = "linux")]
    if let Ok(meminfo) = std::fs::read_to_string("/proc/meminfo") {
        for line in meminfo.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                if let Some(kb) = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok()) {
                    return ((kb as f64) / (1024.0 * 1024.0)).round().max(1.0) as u64;
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn sysctlbyname(
                name: *const std::ffi::c_char,
                oldp: *mut std::ffi::c_void,
                oldlenp: *mut usize,
                newp: *mut std::ffi::c_void,
                newlen: usize,
            ) -> std::ffi::c_int;
        }
        let mut bytes: u64 = 0;
        let mut len = std::mem::size_of::<u64>();
        let ok = unsafe {
            sysctlbyname(
                b"hw.memsize\0".as_ptr().cast(),
                (&mut bytes as *mut u64).cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if ok == 0 && bytes > 0 {
            return ((bytes as f64) / (1024.0 * 1024.0 * 1024.0)).round().max(1.0) as u64;
        }
    }
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        struct MemoryStatusEx {
            dw_length: u32,
            dw_memory_load: u32,
            ull_total_phys: u64,
            ull_avail_phys: u64,
            ull_total_page_file: u64,
            ull_avail_page_file: u64,
            ull_total_virtual: u64,
            ull_avail_virtual: u64,
            ull_avail_extended_virtual: u64,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
        }
        let mut status = MemoryStatusEx {
            dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
            dw_memory_load: 0,
            ull_total_phys: 0,
            ull_avail_phys: 0,
            ull_total_page_file: 0,
            ull_avail_page_file: 0,
            ull_total_virtual: 0,
            ull_avail_virtual: 0,
            ull_avail_extended_virtual: 0,
        };
        if unsafe { GlobalMemoryStatusEx(&mut status) } != 0 && status.ull_total_phys > 0 {
            return ((status.ull_total_phys as f64) / (1024.0 * 1024.0 * 1024.0))
                .round()
                .max(1.0) as u64;
        }
    }
    8
}

#[cfg(target_os = "windows")]
fn run_windows_powercfg_batch(cmds: Vec<Vec<&'static str>>) {
    let Some((last, init)) = cmds.split_last() else {
        return;
    };
    thread::scope(|scope| {
        for cmd in init {
            scope.spawn(move || {
                let _ = silent_command(cmd[0])
                    .args(&cmd[1..])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            });
        }
    });
    let _ = silent_command(last[0])
        .args(&last[1..])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

struct PollControl {
    stop_tx: tokio::sync::watch::Sender<bool>,
    _keep_rx: tokio::sync::watch::Receiver<bool>,
}

impl PollControl {
    fn new() -> Self {
        let (stop_tx, _keep_rx) = tokio::sync::watch::channel(false);
        Self { stop_tx, _keep_rx }
    }

    fn is_stopped(&self) -> bool {
        *self.stop_tx.borrow()
    }

    fn stop(&self) {
        let _ = self.stop_tx.send_replace(true);
    }

    async fn wait_stopped(&self) {
        let mut rx = self.stop_tx.subscribe();
        let _ = rx.wait_for(|&stopped| stopped).await;
    }
}

fn wake_udp_responder(port: u16) {
    if let Ok(sock) = UdpSocket::bind("127.0.0.1:0") {
        let _ = sock.send_to(b"hivra-stop", ("127.0.0.1", port));
    }
}

struct ActiveHostMode {
    session_gen: u64,
    pairing_code: String,
    lid_closed_awake: bool,
    power_mode: String,
    discovery_port: u16,
    stop_flag: Arc<AtomicBool>,
    responder_thread: Option<thread::JoinHandle<()>>,
    inhibit_child: Option<Child>,
}

impl Drop for ActiveHostMode {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        wake_udp_responder(self.discovery_port);
        if let Some(handle) = self.responder_thread.take() {
            let _ = handle.join();
        }
        if let Some(mut child) = self.inhibit_child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

struct HostModeRuntimeState {
    session_gen: u64,
    paired_hub_url: Option<String>,
    heartbeat_token: Option<String>,
    active: Option<ActiveHostMode>,
    poll_control: Option<Arc<PollControl>>,
}

pub struct HostModeManager {
    node_id: String,
    name: Mutex<String>,
    settings: Arc<Mutex<HostSettings>>,
    lan_discoverable: Arc<AtomicBool>,
    state: Mutex<HostModeRuntimeState>,
}

impl Drop for HostModeManager {
    fn drop(&mut self) {
        let _ = self.disable();
    }
}

impl HostModeManager {
    pub fn new() -> Self {
        let host_name = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "hivra-desktop-host".to_string());
        let defaults = HostSettings::default();
        let lan_discoverable = Arc::new(AtomicBool::new(defaults.lan_discoverable));
        Self {
            node_id: generate_node_id(),
            name: Mutex::new(host_name),
            settings: Arc::new(Mutex::new(defaults)),
            lan_discoverable,
            state: Mutex::new(HostModeRuntimeState {
                session_gen: 0,
                paired_hub_url: None,
                heartbeat_token: None,
                active: None,
                poll_control: None,
            }),
        }
    }

    pub fn shutdown(&self) {
        let _ = self.disable();
    }

    #[cfg(test)]
    pub fn update_settings(&self, next: HostSettings) -> HostModeStatus {
        self.lan_discoverable.store(next.lan_discoverable, Ordering::Release);
        *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = next;
        self.status()
    }

    pub fn merge_settings(&self, patch: HostSettingsPatch) -> HostModeStatus {
        let mut guard = self.settings.lock().unwrap_or_else(|e| e.into_inner());
        let next = guard.merged_with(patch);
        self.lan_discoverable.store(next.lan_discoverable, Ordering::Release);
        *guard = next;
        drop(guard);
        self.status()
    }

    pub fn status(&self) -> HostModeStatus {
        let name = self.name.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let settings = self.settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let paired_hub_url = state.paired_hub_url.clone();
        match state.active.as_ref() {
            Some(state) => HostModeStatus {
                enabled: true,
                node_id: self.node_id.clone(),
                name,
                platform: current_platform().to_string(),
                pairing_code: Some(state.pairing_code.clone()),
                pairing_hint: Some(mask_pairing_code(&state.pairing_code)),
                paired_hub_url,
                settings,
                discovery_port: state.discovery_port,
                daemon_port: DEFAULT_DAEMON_PORT,
                lid_closed_awake: state.lid_closed_awake,
                power_mode: state.power_mode.clone(),
            },
            None => HostModeStatus {
                enabled: false,
                node_id: self.node_id.clone(),
                name,
                platform: current_platform().to_string(),
                pairing_code: None,
                pairing_hint: None,
                paired_hub_url,
                settings,
                discovery_port: DEFAULT_DISCOVERY_PORT,
                daemon_port: DEFAULT_DAEMON_PORT,
                lid_closed_awake: false,
                power_mode: "inactive".to_string(),
            },
        }
    }

    pub fn enable(&self, name_override: Option<String>, lid_closed: bool) -> Result<HostModeStatus, String> {
        if let Some(custom) = name_override {
            let trimmed = custom.trim();
            if !trimmed.is_empty() {
                *self.name.lock().unwrap_or_else(|e| e.into_inner()) = trimmed.to_string();
            }
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.active.is_some() {
            drop(state);
            return Ok(self.status());
        }

        let pairing_code = generate_pairing_code();
        let (capabilities, inhibit_child, power_mode) = thread::scope(|scope| {
            let caps_handle = scope.spawn(move || collect_capabilities_cached(lid_closed));

            let inhibit_child: Option<Child>;
            let power_mode: String;

            #[cfg(target_os = "windows")]
            {
                run_windows_powercfg_batch(windows_lid_closed_commands(lid_closed));
                inhibit_child = None;
                power_mode = if lid_closed {
                    "windows-lid-closed-ac".to_string()
                } else {
                    "windows-keep-awake-ac".to_string()
                };
            }
            #[cfg(target_os = "linux")]
            {
                let cmd = linux_inhibit_command(lid_closed);
                inhibit_child = silent_command(cmd[0])
                    .args(&cmd[1..])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .ok();
                power_mode = "linux-systemd-inhibit-lid".to_string();
            }
            #[cfg(not(any(target_os = "windows", target_os = "linux")))]
            {
                inhibit_child = silent_command("caffeinate")
                    .args(["-s", "-i"])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .ok();
                power_mode = "macos-caffeinate-ac".to_string();
            }

            let caps = caps_handle
                .join()
                .unwrap_or_else(|_| collect_capabilities_cached(lid_closed));
            (caps, inhibit_child, power_mode)
        });

        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let thread_lan_discoverable = Arc::clone(&self.lan_discoverable);
        let node_id = self.node_id.clone();
        let name = self.name.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let pairing_hint = mask_pairing_code(&pairing_code);
        let platform = current_platform().to_string();
        let arch = std::env::consts::ARCH.to_string();

        let mut inhibit_child = inhibit_child;
        let socket = match UdpSocket::bind(format!("0.0.0.0:{DEFAULT_DISCOVERY_PORT}"))
            .or_else(|_| UdpSocket::bind("0.0.0.0:0"))
        {
            Ok(s) => s,
            Err(e) => {
                if let Some(mut child) = inhibit_child.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                #[cfg(target_os = "windows")]
                run_windows_powercfg_batch(windows_restore_power_commands());
                return Err(format!("Could not bind LAN discovery socket: {e}"));
            }
        };
        let _ = socket.set_read_timeout(Some(Duration::from_millis(250)));
        let _ = socket.join_multicast_v4(&Ipv4Addr::new(224, 0, 0, 251), &Ipv4Addr::UNSPECIFIED);
        let discovery_port = socket.local_addr().map(|a| a.port()).unwrap_or(DEFAULT_DISCOVERY_PORT);

        let responder_thread = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut payload_buf = Vec::with_capacity(512);
            while !thread_stop.load(Ordering::Acquire) {
                match socket.recv_from(&mut buf) {
                    Ok((len, sender)) => {
                        if thread_stop.load(Ordering::Acquire) {
                            break;
                        }
                        if !thread_lan_discoverable.load(Ordering::Relaxed) {
                            continue;
                        }
                        if len < 2 || buf[0] != b'{' {
                            continue;
                        }
                        if let Ok(probe) = serde_json::from_slice::<DiscoverProbe>(&buf[..len]) {
                            if probe.protocol == HIVRA_LAN_PROTOCOL && probe.kind == "discover" {
                                let beacon = HostBeaconRef {
                                    protocol: HIVRA_LAN_PROTOCOL,
                                    kind: "host-beacon",
                                    nonce: &probe.nonce,
                                    node_id: &node_id,
                                    name: &name,
                                    hostname: &name,
                                    platform: &platform,
                                    arch: &arch,
                                    daemon_port: DEFAULT_DAEMON_PORT,
                                    ssh_port: 22,
                                    lan_addresses: &[],
                                    pairing_hint: &pairing_hint,
                                    capabilities: &capabilities,
                                };
                                payload_buf.clear();
                                if serde_json::to_writer(&mut payload_buf, &beacon).is_ok() {
                                    let _ = socket.send_to(&payload_buf, sender);
                                }
                            }
                        }
                    }
                    Err(err)
                        if err.kind() == std::io::ErrorKind::Interrupted
                            || err.kind() == std::io::ErrorKind::WouldBlock
                            || err.kind() == std::io::ErrorKind::TimedOut =>
                    {
                        continue;
                    }
                    Err(_) => break,
                }
            }
        });

        state.session_gen = state.session_gen.wrapping_add(1);
        let session_gen = state.session_gen;
        state.active = Some(ActiveHostMode {
            session_gen,
            pairing_code,
            lid_closed_awake: lid_closed,
            power_mode,
            discovery_port,
            stop_flag,
            responder_thread: Some(responder_thread),
            inhibit_child,
        });
        drop(state);
        Ok(self.status())
    }

    pub fn disable(&self) -> HostModeStatus {
        let (control, active_to_drop) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.session_gen = state.session_gen.wrapping_add(1);
            state.paired_hub_url = None;
            state.heartbeat_token = None;
            (state.poll_control.take(), state.active.take())
        };
        if let Some(control) = control {
            control.stop();
        }
        let had_active = active_to_drop.is_some();
        drop(active_to_drop);
        shutdown_windows_screen_worker();
        #[cfg(target_os = "windows")]
        if had_active {
            run_windows_powercfg_batch(windows_restore_power_commands());
        }
        #[cfg(not(target_os = "windows"))]
        let _ = had_active;
        self.status()
    }

    fn disable_if_generation(&self, expected_gen: u64) {
        let (control, active_to_drop) = {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let matches = state.active.as_ref().is_some_and(|a| a.session_gen == expected_gen);
            if !matches {
                return;
            }
            state.session_gen = state.session_gen.wrapping_add(1);
            state.paired_hub_url = None;
            state.heartbeat_token = None;
            (state.poll_control.take(), state.active.take())
        };
        if let Some(control) = control {
            control.stop();
        }
        let had_active = active_to_drop.is_some();
        drop(active_to_drop);
        shutdown_windows_screen_worker();
        #[cfg(target_os = "windows")]
        if had_active {
            run_windows_powercfg_batch(windows_restore_power_commands());
        }
        #[cfg(not(target_os = "windows"))]
        let _ = had_active;
    }

    fn commit_pairing_for_generation(
        &self,
        expected_gen: u64,
        hub_url: String,
        heartbeat_token: String,
        settings: Option<HostSettings>,
        name: Option<String>,
    ) -> Option<Arc<PollControl>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let matches = state.active.as_ref().is_some_and(|a| a.session_gen == expected_gen);
        if !matches {
            return None;
        }
        if let Some(next_settings) = settings {
            self.lan_discoverable.store(next_settings.lan_discoverable, Ordering::Release);
            *self.settings.lock().unwrap_or_else(|e| e.into_inner()) = next_settings;
        }
        if let Some(next_name) = name {
            let trimmed = next_name.trim();
            if !trimmed.is_empty() {
                *self.name.lock().unwrap_or_else(|e| e.into_inner()) = trimmed.to_string();
            }
        }
        state.paired_hub_url = Some(hub_url);
        state.heartbeat_token = Some(heartbeat_token);
        let next_control = Arc::new(PollControl::new());
        if let Some(prev) = state.poll_control.replace(Arc::clone(&next_control)) {
            prev.stop();
        }
        Some(next_control)
    }

    pub async fn enable_from_deep_link(
        self: &Arc<Self>,
        req: HostEnableDeepLink,
        http: reqwest::Client,
    ) -> Result<HostModeStatus, String> {
        let was_already_active = self.state.lock().unwrap_or_else(|e| e.into_inner()).active.is_some();
        let manager_for_enable = Arc::clone(self);
        let lid_closed = req.settings.lid_closed_awake;
        // Do not mutate live settings/lan_discoverable/name before the claim succeeds.
        let _ = tokio::task::spawn_blocking(move || manager_for_enable.enable(None, lid_closed))
            .await
            .map_err(|e| format!("Host Mode enable worker failed: {e}"))??;
        let claimed_gen = match self.state.lock().unwrap_or_else(|e| e.into_inner()).active.as_ref() {
            Some(active) => active.session_gen,
            None => return Err("Host Mode was disabled before claim started".to_string()),
        };

        let node_id = self.node_id.clone();
        let name = req
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| self.name.lock().unwrap_or_else(|e| e.into_inner()).clone());
        let capabilities = match try_collect_capabilities_fast(lid_closed) {
            Some(c) => c,
            None => match tokio::task::spawn_blocking(move || collect_capabilities_cached(lid_closed)).await {
                Ok(c) => c,
                Err(e) => {
                    if !was_already_active {
                        let m = Arc::clone(self);
                        let _ = tokio::task::spawn_blocking(move || m.disable_if_generation(claimed_gen)).await;
                    }
                    return Err(format!("Capability probe failed: {e}"));
                }
            },
        };

        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct ClaimRequest<'a> {
            node_id: &'a str,
            name: &'a str,
            hostname: &'a str,
            platform: &'a str,
            arch: &'a str,
            lan_addresses: &'a [&'a str],
            daemon_port: u16,
            ssh_port: u16,
            capabilities: HostCapabilities,
        }

        let claim_url = format!("{}/api/infrastructure/lan-hosts/claim", req.hub_url);
        let payload = ClaimRequest {
            node_id: &node_id,
            name: &name,
            hostname: &name,
            platform: current_platform(),
            arch: std::env::consts::ARCH,
            lan_addresses: &[],
            daemon_port: DEFAULT_DAEMON_PORT,
            ssh_port: 22,
            capabilities,
        };

        let rollback_if_new = |manager: Arc<Self>| async move {
            if !was_already_active {
                let _ = tokio::task::spawn_blocking(move || manager.disable_if_generation(claimed_gen)).await;
            }
        };

        let response = match http
            .post(&claim_url)
            .header("authorization", format!("Bearer {}", req.claim_token))
            .json(&payload)
            .timeout(Duration::from_secs(15))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                rollback_if_new(Arc::clone(self)).await;
                return Err(format!("Could not reach Hivra hub: {e}"));
            }
        };

        if !response.status().is_success() {
            let code = response.status().as_u16();
            rollback_if_new(Arc::clone(self)).await;
            return Err(format!("Hivra claim failed (HTTP {code})"));
        }

        let body: ClaimTokenEnvelope = match response.json().await {
            Ok(b) => b,
            Err(e) => {
                rollback_if_new(Arc::clone(self)).await;
                return Err(format!("Invalid claim response: {e}"));
            }
        };
        let heartbeat_token = match body.into_heartbeat_token() {
            Some(tok) => tok,
            None => {
                rollback_if_new(Arc::clone(self)).await;
                return Err("Hub did not return a host heartbeat token".to_string());
            }
        };

        let Some(next_control) = self.commit_pairing_for_generation(
            claimed_gen,
            req.hub_url.clone(),
            heartbeat_token.clone(),
            Some(req.settings.clone()),
            req.name.clone(),
        ) else {
            return Err("Host Mode was disabled before pairing finished".to_string());
        };
        let hub_url = req.hub_url;
        let poll_node_id = self.node_id.clone();
        let poll_settings = Arc::clone(&self.settings);
        tauri::async_runtime::spawn(async move {
            run_remote_control_poll_loop(
                http,
                hub_url,
                heartbeat_token,
                poll_node_id,
                poll_settings,
                next_control,
            )
            .await;
        });

        Ok(self.status())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaimTokenData {
    heartbeat_token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClaimTokenEnvelope {
    data: Option<ClaimTokenData>,
    heartbeat_token: Option<String>,
}

impl ClaimTokenEnvelope {
    pub(crate) fn into_heartbeat_token(self) -> Option<String> {
        self.data
            .and_then(|d| d.heartbeat_token)
            .or(self.heartbeat_token)
            .filter(|s| s.starts_with("hvn_"))
    }
}

fn clamp_remote_settings(local: &HostSettings, remote: HostSettings) -> HostSettings {
    HostSettings {
        allow_remote_commands: local.allow_remote_commands && remote.allow_remote_commands,
        allow_screen_stream: local.allow_screen_stream && remote.allow_screen_stream,
        allow_agents: local.allow_agents && remote.allow_agents,
        ..remote
    }
}

pub(crate) fn next_poll_delay(consecutive_errors: u32, executed_command: bool) -> Duration {
    if executed_command {
        return Duration::from_millis(250);
    }
    if consecutive_errors == 0 {
        return Duration::from_secs(2);
    }
    let shift = consecutive_errors.min(4);
    Duration::from_secs((2u64 << shift).min(30))
}

pub(crate) fn next_poll_delay_with_idle(
    consecutive_errors: u32,
    executed_command: bool,
    idle_elapsed: Duration,
) -> Duration {
    if executed_command || consecutive_errors > 0 {
        return next_poll_delay(consecutive_errors, executed_command);
    }
    if idle_elapsed >= Duration::from_secs(60) {
        Duration::from_secs(5)
    } else {
        Duration::from_secs(2)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PollRequest<'a> {
    node_id: &'a str,
    daemon_port: u16,
    capabilities: HostCapabilities,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PollCommand {
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_shell_kind")]
    pub kind: String,
    #[serde(default)]
    pub command: String,
    pub timeout_seconds: Option<u64>,
}

fn default_shell_kind() -> String {
    "shell".to_string()
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PollData {
    pub settings: Option<HostSettings>,
    pub command: Option<PollCommand>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PollEnvelope {
    pub data: Option<PollData>,
    pub settings: Option<HostSettings>,
    pub command: Option<PollCommand>,
}

impl PollEnvelope {
    pub(crate) fn into_parts(self) -> (Option<HostSettings>, Option<PollCommand>) {
        if let Some(d) = self.data {
            (d.settings, d.command)
        } else {
            (self.settings, self.command)
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScreenshotResultJson {
    pub image_data_url: String,
    pub bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandResult {
    pub status: &'static str,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_json: Option<ScreenshotResultJson>,
}

impl CommandResult {
    fn failed(stderr: impl Into<String>) -> Self {
        Self {
            status: "failed",
            exit_code: 1,
            stdout: String::new(),
            stderr: stderr.into(),
            result_json: None,
        }
    }
}

fn is_safe_command_id(cmd_id: &str) -> bool {
    !cmd_id.is_empty()
        && cmd_id.len() <= 128
        && cmd_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

async fn run_remote_control_poll_loop(
    http: reqwest::Client,
    hub_url: String,
    token: String,
    node_id: String,
    shared_settings: Arc<Mutex<HostSettings>>,
    control: Arc<PollControl>,
) {
    let poll_url = format!("{hub_url}/api/infrastructure/lan-hosts/poll");
    let auth_header = format!("Bearer {token}");
    let mut consecutive_errors: u32 = 0;
    let mut last_command_at = Instant::now();
    let mut cached_poll: Option<(HostCapabilities, String)> = None;

    while !control.is_stopped() {
        let lid_closed = shared_settings.lock().unwrap_or_else(|e| e.into_inner()).lid_closed_awake;
        let caps = match try_collect_capabilities_fast(lid_closed) {
            Some(c) => c,
            None => match tokio::task::spawn_blocking(move || collect_capabilities_cached(lid_closed)).await {
                Ok(c) => c,
                Err(_) => HostCapabilities {
                    cpu_cores: 2,
                    memory_gb: 8,
                    docker_available: false,
                    wsl_available: false,
                    lid_closed_awake: lid_closed,
                },
            },
        };
        if control.is_stopped() {
            break;
        }
        let body_json = match &cached_poll {
            Some((cached_caps, cached_json)) if *cached_caps == caps => cached_json.clone(),
            _ => {
                let poll_body = PollRequest {
                    node_id: &node_id,
                    daemon_port: DEFAULT_DAEMON_PORT,
                    capabilities: caps.clone(),
                };
                let serialized = serde_json::to_string(&poll_body).unwrap_or_else(|_| "{}".to_string());
                cached_poll = Some((caps, serialized.clone()));
                serialized
            }
        };
        let res = http
            .post(&poll_url)
            .header("authorization", &auth_header)
            .header("content-type", "application/json")
            .body(body_json)
            .timeout(Duration::from_secs(15))
            .send()
            .await;

        let mut executed_command = false;
        let mut poll_ok = false;

        if let Ok(resp) = res {
            if resp.status().is_success() {
                if let Ok(envelope) = resp.json::<PollEnvelope>().await {
                    poll_ok = true;
                    let (remote_settings, maybe_cmd) = envelope.into_parts();
                    if let Some(cmd_obj) = maybe_cmd {
                        let timeout_secs = cmd_obj.timeout_seconds.unwrap_or(60).clamp(5, 300);
                        if !cmd_obj.id.is_empty() {
                            let local = shared_settings.lock().unwrap_or_else(|e| e.into_inner()).clone();
                            let s_clone = match remote_settings {
                                Some(parsed) => clamp_remote_settings(&local, parsed),
                                None => local,
                            };
                            let cmd_id = cmd_obj.id;
                            if is_safe_command_id(&cmd_id) {
                            executed_command = true;
                            last_command_at = Instant::now();
                            let kind = cmd_obj.kind;
                            let command = cmd_obj.command;
                            let result_payload = tokio::task::spawn_blocking(move || {
                                execute_remote_command(&kind, &command, &s_clone, Duration::from_secs(timeout_secs))
                            })
                            .await
                            .unwrap_or_else(|_| CommandResult::failed("Command worker panicked"));

                            let result_url = format!("{hub_url}/api/infrastructure/lan-hosts/commands/{cmd_id}/result");
                            let _ = http
                                .post(&result_url)
                                .header("authorization", &auth_header)
                                .json(&result_payload)
                                .timeout(Duration::from_secs(20))
                                .send()
                                .await;
                            }
                        }
                    }
                }
            }
        }

        if poll_ok {
            consecutive_errors = 0;
        } else {
            consecutive_errors = consecutive_errors.saturating_add(1);
        }

        if control.is_stopped() {
            break;
        }
        let delay = next_poll_delay_with_idle(consecutive_errors, executed_command, last_command_at.elapsed());
        let _ = tokio::time::timeout(delay, control.wait_stopped()).await;
    }
}

fn read_capped<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut captured = Vec::with_capacity(max_bytes.min(16 * 1024));
    let mut scratch = [0u8; 8192];
    loop {
        match reader.read(&mut scratch) {
            Ok(0) => break,
            Ok(n) => {
                if captured.len() < max_bytes {
                    let take = (max_bytes - captured.len()).min(n);
                    captured.extend_from_slice(&scratch[..take]);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    captured
}

#[cfg(unix)]
fn kill_unix_process_group(pid: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    const SIGKILL: i32 = 9;
    if let Ok(pgid) = i32::try_from(pid) {
        if pgid > 0 {
            unsafe {
                let _ = kill(-pgid, SIGKILL);
            }
        }
    }
}

pub(crate) fn run_shell_with_timeout(command: &str, timeout: Duration) -> CommandResult {
    let spawn_result = {
        #[cfg(target_os = "windows")]
        {
            silent_command("cmd")
                .args(["/C", command])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let mut cmd = silent_command("sh");
            cmd.args(["-lc", command])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .process_group(0);
            cmd.spawn()
        }
        #[cfg(not(any(target_os = "windows", unix)))]
        {
            silent_command("sh")
                .args(["-lc", command])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
        }
    };

    let mut child = match spawn_result {
        Ok(c) => c,
        Err(err) => return CommandResult::failed(err.to_string()),
    };

    let eof_signal = Arc::new((Mutex::new(0u8), Condvar::new()));
    let mut expected_pipes: u8 = 0;

    let (out_tx, out_rx) = std::sync::mpsc::channel();
    if let Some(out) = child.stdout.take() {
        expected_pipes += 1;
        let eof = Arc::clone(&eof_signal);
        thread::spawn(move || {
            let data = read_capped(out, MAX_COMMAND_OUTPUT_BYTES);
            let _ = out_tx.send(data);
            let (lock, cvar) = &*eof;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) += 1;
            cvar.notify_one();
        });
    }
    let (err_tx, err_rx) = std::sync::mpsc::channel();
    if let Some(err) = child.stderr.take() {
        expected_pipes += 1;
        let eof = Arc::clone(&eof_signal);
        thread::spawn(move || {
            let data = read_capped(err, MAX_COMMAND_OUTPUT_BYTES);
            let _ = err_tx.send(data);
            let (lock, cvar) = &*eof;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) += 1;
            cvar.notify_one();
        });
    }

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut wait_step = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    timed_out = true;
                    #[cfg(target_os = "windows")]
                    {
                        let _ = silent_command("taskkill")
                            .args(["/F", "/T", "/PID", &child.id().to_string()])
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status();
                    }
                    #[cfg(unix)]
                    {
                        kill_unix_process_group(child.id());
                    }
                    let _ = child.kill();
                    break child.wait().ok();
                }
                let sleep_for = wait_step.min(deadline - now);
                let (lock, cvar) = &*eof_signal;
                let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                if *guard < expected_pipes {
                    let _ = cvar.wait_timeout_while(guard, sleep_for, |done| *done < expected_pipes);
                } else {
                    drop(guard);
                    thread::sleep(sleep_for);
                }
                wait_step = adaptive_wait_step(wait_step, deadline.saturating_duration_since(Instant::now()));
            }
            Err(_) => break None,
        }
    };

    let pipe_wait = if timed_out { Duration::from_millis(200) } else { Duration::from_millis(500) };
    let out_bytes = out_rx.recv_timeout(pipe_wait).unwrap_or_default();
    let err_bytes = err_rx.recv_timeout(pipe_wait).unwrap_or_default();
    let stdout = bytes_to_capped_utf8(out_bytes, MAX_COMMAND_OUTPUT_CHARS);
    let stderr = bytes_to_capped_utf8(err_bytes, MAX_COMMAND_OUTPUT_CHARS);
    let code = status.and_then(|s| s.code()).unwrap_or(1);

    CommandResult {
        status: if timed_out { "timed_out" } else if code == 0 { "completed" } else { "failed" },
        exit_code: code,
        stdout,
        stderr,
        result_json: None,
    }
}

fn execute_remote_command(
    kind: &str,
    command: &str,
    settings: &HostSettings,
    timeout: Duration,
) -> CommandResult {
    match kind {
        "shell" => {
            if !settings.allow_remote_commands {
                return CommandResult::failed("Remote commands are disabled in this host's Customize settings.");
            }
            run_shell_with_timeout(command, timeout)
        }
        "screenshot" => {
            if !settings.allow_screen_stream {
                return CommandResult::failed("Desktop screen view is disabled in this host's Customize settings.");
            }
            capture_screen_jpeg_payload()
        }
        _ => CommandResult::failed(format!("Unsupported command kind: {kind}")),
    }
}

pub(crate) fn adaptive_wait_step(current: Duration, remaining: Duration) -> Duration {
    let next_ms = match current.as_millis() {
        0..=1 => 2,
        2..=3 => 4,
        4..=7 => 8,
        8..=14 => 15,
        _ => 25,
    };
    Duration::from_millis(next_ms).min(remaining)
}

pub(crate) fn bytes_to_capped_utf8(bytes: Vec<u8>, max_chars: usize) -> String {
    if bytes.len() <= max_chars {
        match String::from_utf8(bytes) {
            Ok(s) => return s,
            Err(err) => return String::from_utf8_lossy(err.as_bytes()).chars().take(max_chars).collect(),
        }
    }
    String::from_utf8_lossy(&bytes).chars().take(max_chars).collect()
}

pub(crate) fn encode_jpeg_data_url(data: &[u8]) -> String {
    const PREFIX: &str = "data:image/jpeg;base64,";
    let mut out = String::with_capacity(PREFIX.len() + (data.len() * 4).div_ceil(3) + 4);
    out.push_str(PREFIX);
    BASE64.encode_string(data, &mut out);
    out
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_base64_capture_line(stdout: &str) -> Option<(usize, String)> {
    const PREFIX: &str = "data:image/jpeg;base64,";
    let line = stdout.trim();
    let (len_str, b64) = line.split_once(':')?;
    let bytes: usize = len_str.trim().parse().ok()?;
    let b64 = b64.trim();
    if bytes == 0 || b64.is_empty() {
        return None;
    }
    let mut data_url = String::with_capacity(PREFIX.len() + b64.len());
    data_url.push_str(PREFIX);
    data_url.push_str(b64);
    Some((bytes, data_url))
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_worker_response(line: &str) -> Result<(usize, String), String> {
    let trimmed = line.trim();
    if let Some(err_msg) = trimmed.strip_prefix("ERR:") {
        let detail = err_msg.trim();
        return Err(if detail.is_empty() {
            "Could not capture desktop screen on this host.".to_string()
        } else {
            detail.to_string()
        });
    }
    parse_windows_base64_capture_line(trimmed)
        .ok_or_else(|| "Could not capture desktop screen on this host.".to_string())
}

#[cfg(target_os = "windows")]
struct WindowsScreenWorker {
    child: Child,
    stdin: std::process::ChildStdin,
    rx: std::sync::mpsc::Receiver<String>,
    last_used: Instant,
}

#[cfg(target_os = "windows")]
impl WindowsScreenWorker {
    fn spawn() -> Option<Self> {
        use std::io::{BufRead, BufReader};

        const PS_WORKER_SCRIPT: &str = r#"Add-Type -AssemblyName System.Windows.Forms,System.Drawing; try { Add-Type -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();' -Name HivraDpi -Namespace HivraWin -PassThru | Out-Null; if (-not [HivraWin.HivraDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][HivraWin.HivraDpi]::SetProcessDPIAware() } } catch {}; $enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object {$_.MimeType -eq 'image/jpeg'}; $ep=New-Object System.Drawing.Imaging.EncoderParameters 1; $ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, 75L); $ms=New-Object System.IO.MemoryStream; while (($line = [Console]::In.ReadLine()) -ne $null) { if ($line -eq 'QUIT') { break } try { $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $raw=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($raw); $g.CopyFromScreen($b.Left,$b.Top,0,0,$raw.Size); $g.Dispose(); $out=$raw; if($b.Width -gt 1920){ $nw=1920; $nh=[int][Math]::Round($b.Height * (1920.0 / $b.Width)); $scaled=New-Object System.Drawing.Bitmap $nw,$nh; $sg=[System.Drawing.Graphics]::FromImage($scaled); $sg.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::Bilinear; $sg.DrawImage($raw,0,0,$nw,$nh); $sg.Dispose(); $raw.Dispose(); $out=$scaled; } $ms.SetLength(0); $out.Save($ms,$enc,$ep); $out.Dispose(); $arr=$ms.ToArray(); [Console]::Out.WriteLine("$($arr.Length):$([Convert]::ToBase64String($arr))"); [Console]::Out.Flush() } catch { [Console]::Out.WriteLine("ERR:$($_.Exception.Message)"); [Console]::Out.Flush() } } $ms.Dispose();"#;

        let mut child = silent_command("powershell")
            .args(["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", PS_WORKER_SCRIPT])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let stdin = child.stdin.take()?;
        let stdout = child.stdout.take()?;
        let (tx, rx) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if tx.send(line.clone()).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Some(Self {
            child,
            stdin,
            rx,
            last_used: Instant::now(),
        })
    }

    fn capture(&mut self) -> Result<Result<(usize, String), String>, ()> {
        use std::io::Write;
        if self.stdin.write_all(b"SNAP
").is_err() || self.stdin.flush().is_err() {
            return Err(());
        }
        let line = self.rx.recv_timeout(Duration::from_secs(10)).map_err(|_| ())?;
        self.last_used = Instant::now();
        Ok(parse_windows_worker_response(&line))
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsScreenWorker {
    fn drop(&mut self) {
        use std::io::Write;
        let _ = self.stdin.write_all(b"QUIT
");
        let _ = self.stdin.flush();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(target_os = "windows")]
static WINDOWS_SCREEN_WORKER: OnceLock<Mutex<Option<WindowsScreenWorker>>> = OnceLock::new();

fn shutdown_windows_screen_worker() {
    #[cfg(target_os = "windows")]
    if let Some(lock) = WINDOWS_SCREEN_WORKER.get() {
        *lock.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[cfg(any(not(any(target_os = "windows", target_os = "macos")), test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinuxCaptureTool {
    Grim,
    Maim,
    Import,
    Scrot,
}

#[cfg(any(not(any(target_os = "windows", target_os = "macos")), test))]
pub(crate) fn linux_capture_tool_order(is_wayland: bool) -> &'static [LinuxCaptureTool] {
    if is_wayland {
        &[
            LinuxCaptureTool::Grim,
            LinuxCaptureTool::Maim,
            LinuxCaptureTool::Import,
            LinuxCaptureTool::Scrot,
        ]
    } else {
        &[
            LinuxCaptureTool::Maim,
            LinuxCaptureTool::Import,
            LinuxCaptureTool::Scrot,
            LinuxCaptureTool::Grim,
        ]
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
static LINUX_CAPTURE_TOOL: OnceLock<Mutex<Option<LinuxCaptureTool>>> = OnceLock::new();

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn run_capture_command_bounded(bin: &std::path::Path, args: &[&str], timeout: Duration) -> Option<Vec<u8>> {
    let mut child = silent_command(bin)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout_pipe = child.stdout.take();
    let reader = stdout_pipe.map(|out| thread::spawn(move || read_capped(out, 16 * 1024 * 1024)));
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    };
    if !status.is_some_and(|s| s.success()) {
        return None;
    }
    let bytes = reader.and_then(|h| h.join().ok()).unwrap_or_default();
    (!bytes.is_empty()).then_some(bytes)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn private_screen_capture_dir() -> Option<std::path::PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let mut builder = std::fs::DirBuilder::new();
    builder.mode(0o700);
    for _ in 0..8 {
        let dir = base.join(format!(
            "hivra-screen-{}-{:016x}",
            std::process::id(),
            rand::thread_rng().gen::<u64>()
        ));
        if builder.create(&dir).is_ok() {
            let meta = std::fs::symlink_metadata(&dir).ok()?;
            extern "C" {
                fn geteuid() -> u32;
            }
            if meta.is_dir() && (meta.permissions().mode() & 0o077) == 0 && meta.uid() == unsafe { geteuid() } {
                return Some(dir);
            }
            let _ = std::fs::remove_dir(&dir);
            return None;
        }
    }
    None
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn try_capture_with_linux_tool(tool: LinuxCaptureTool) -> Option<Vec<u8>> {
    let timeout = Duration::from_secs(10);
    match tool {
        LinuxCaptureTool::Grim => {
            let bin = find_executable_in_path("grim")?;
            run_capture_command_bounded(&bin, &["-t", "jpeg", "-q", "75", "-"], timeout)
        }
        LinuxCaptureTool::Maim => {
            let bin = find_executable_in_path("maim")?;
            run_capture_command_bounded(&bin, &["-f", "jpg", "-m", "7"], timeout)
        }
        LinuxCaptureTool::Import => {
            let bin = find_executable_in_path("import")?;
            run_capture_command_bounded(&bin, &["-window", "root", "-quality", "75", "jpeg:-"], timeout)
        }
        LinuxCaptureTool::Scrot => {
            let bin = find_executable_in_path("scrot")?;
            let dir = private_screen_capture_dir()?;
            let tmp = dir.join(format!("capture-{}.jpg", rand::thread_rng().gen::<u64>()));
            let tmp_str = tmp.to_string_lossy().into_owned();
            let mut child = match silent_command(bin)
                .args(["-q", "75", &tmp_str])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(child) => child,
                Err(_) => {
                    let _ = std::fs::remove_dir(&dir);
                    return None;
                }
            };
            let deadline = Instant::now() + timeout;
            let ok = loop {
                match child.try_wait() {
                    Ok(Some(st)) => break st.success(),
                    Ok(None) => {
                        if Instant::now() >= deadline {
                            let _ = child.kill();
                            let _ = child.wait();
                            break false;
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                    Err(_) => break false,
                }
            };
            let bytes = if ok { std::fs::read(&tmp).ok() } else { None };
            let _ = std::fs::remove_file(&tmp);
            let _ = std::fs::remove_dir(&dir);
            bytes.filter(|data| !data.is_empty())
        }
    }
}

fn screenshot_completed(data: &[u8]) -> CommandResult {
    CommandResult {
        status: "completed",
        exit_code: 0,
        stdout: String::new(),
        stderr: String::new(),
        result_json: Some(ScreenshotResultJson {
            image_data_url: encode_jpeg_data_url(data),
            bytes: data.len(),
        }),
    }
}

fn capture_screen_jpeg_payload() -> CommandResult {
    #[cfg(target_os = "windows")]
    {
        const WORKER_IDLE_TTL: Duration = Duration::from_secs(120);
        let lock = WINDOWS_SCREEN_WORKER.get_or_init(|| Mutex::new(None));
        let mut slot = lock.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_ref().is_some_and(|w| w.last_used.elapsed() >= WORKER_IDLE_TTL) {
            *slot = None;
        }
        for _attempt in 0..2 {
            if slot.is_none() {
                *slot = WindowsScreenWorker::spawn();
            }
            let Some(worker) = slot.as_mut() else {
                break;
            };
            match worker.capture() {
                Ok(Ok((bytes, image_data_url))) => {
                    return CommandResult {
                        status: "completed",
                        exit_code: 0,
                        stdout: String::new(),
                        stderr: String::new(),
                        result_json: Some(ScreenshotResultJson { image_data_url, bytes }),
                    };
                }
                Ok(Err(msg)) => return CommandResult::failed(msg),
                Err(()) => {
                    *slot = None;
                }
            }
        }
        return CommandResult::failed("Could not capture desktop screen on this host.");
    }

    #[cfg(target_os = "macos")]
    {
        let tmp = std::env::temp_dir().join(format!("hivra-screen-{}.jpg", rand::thread_rng().gen::<u64>()));
        let ok = silent_command("/usr/sbin/screencapture")
            .args(["-x", "-t", "jpg", &tmp.to_string_lossy()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if !ok {
            let _ = std::fs::remove_file(&tmp);
            return CommandResult::failed("Could not capture desktop screen on this host.");
        }
        if std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0) > 400_000 {
            let tmp_str = tmp.to_string_lossy().into_owned();
            let _ = silent_command("/usr/bin/sips")
                .args(["-Z", "1920", "--setProperty", "formatOptions", "75", &tmp_str, "--out", &tmp_str])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let bytes = std::fs::read(&tmp);
        let _ = std::fs::remove_file(&tmp);
        return match bytes {
            Ok(data) if !data.is_empty() => screenshot_completed(&data),
            Ok(_) => CommandResult::failed("Could not capture desktop screen on this host."),
            Err(err) => CommandResult::failed(err.to_string()),
        };
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let cache = LINUX_CAPTURE_TOOL.get_or_init(|| Mutex::new(None));
        let cached = *cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tool) = cached {
            if let Some(data) = try_capture_with_linux_tool(tool) {
                return screenshot_completed(&data);
            }
            *cache.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        let is_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
        for &tool in linux_capture_tool_order(is_wayland) {
            if Some(tool) == cached {
                continue;
            }
            if let Some(data) = try_capture_with_linux_tool(tool) {
                *cache.lock().unwrap_or_else(|e| e.into_inner()) = Some(tool);
                return screenshot_completed(&data);
            }
        }
        CommandResult::failed("Could not capture desktop screen on this host.")
    }
}

pub fn build_unified_setup_args(
    tier: &str,
    include_mcp: bool,
    accept_memory_consent: bool,
) -> Result<Vec<String>, String> {
    let clean_tier = tier.trim().to_lowercase();
    if !matches!(
        clean_tier.as_str(),
        "observe" | "workspace-coop" | "fleet-operator"
    ) {
        return Err(format!(
            "Invalid permission tier '{tier}' (expected observe, workspace-coop, or fleet-operator)"
        ));
    }
    let mut args = vec![
        "setup".to_string(),
        "--tier".to_string(),
        clean_tier,
        "--json".to_string(),
    ];
    if include_mcp {
        args.push("--with-mcp".to_string());
    } else {
        args.push("--no-mcp".to_string());
    }
    if accept_memory_consent {
        args.push("--accept-memory-consent".to_string());
    }
    Ok(args)
}

pub fn build_agent_move_args(
    direction: &str,
    mode: &str,
    computer_id: Option<&str>,
    workspace_path: Option<&str>,
) -> Result<Vec<String>, String> {
    let dir = direction.trim().to_lowercase();
    if !matches!(dir.as_str(), "cloud" | "local") {
        return Err(format!(
            "Invalid move direction '{direction}' (expected cloud or local)"
        ));
    }
    let clean_mode = mode.trim().to_lowercase();
    if !matches!(clean_mode.as_str(), "transfer" | "delegate") {
        return Err(format!(
            "Invalid move mode '{mode}' (expected transfer or delegate)"
        ));
    }
    let mut args = vec![
        "move".to_string(),
        dir,
        "--mode".to_string(),
        clean_mode,
        "--json".to_string(),
    ];
    if let Some(comp) = computer_id.map(str::trim).filter(|s| !s.is_empty()) {
        if comp.starts_with('-') || comp.len() > 160 {
            return Err("Invalid computer_id".to_string());
        }
        args.push("--computer".to_string());
        args.push(comp.to_string());
    }
    if let Some(cwd) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
        if cwd.starts_with('-') || cwd.len() > 512 {
            return Err("Invalid workspace_path".to_string());
        }
        args.push("--cwd".to_string());
        args.push(cwd.to_string());
    }
    Ok(args)
}

pub fn build_peer_send_args(to_peer_id: &str, body: &str) -> Result<Vec<String>, String> {
    let target = to_peer_id.trim();
    let msg = body.trim();
    if target.is_empty() || target.starts_with('-') || target.len() > 160 || target.chars().any(|c| c.is_control()) {
        return Err("Invalid to_peer_id".to_string());
    }
    if msg.is_empty() || msg.len() > 4096 || msg.chars().any(|c| matches!(c, '\0' | '\r' | '\n')) {
        return Err("Message body must be 1..4096 characters without control characters".to_string());
    }
    Ok(vec![
        "peer".to_string(),
        "send".to_string(),
        "--json".to_string(),
        "--".to_string(),
        target.to_string(),
        msg.to_string(),
    ])
}

pub fn read_local_moves_from_dir(dir: &std::path::Path) -> Vec<serde_json::Value> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    let mut moves: Vec<serde_json::Value> = entries
        .flatten()
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("json"))
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .collect();
    moves.sort_by(|a, b| {
        let ta = a.get("updated_at").or_else(|| a.get("created_at")).and_then(|v| v.as_str()).unwrap_or("");
        let tb = b.get("updated_at").or_else(|| b.get("created_at")).and_then(|v| v.as_str()).unwrap_or("");
        tb.cmp(ta)
    });
    moves.truncate(25);
    moves
}

fn resolve_local_mesh_socket_path() -> Option<std::path::PathBuf> {
    if let Ok(raw) = std::env::var("HIVRA_MESH_SOCKET") {
        let t = raw.trim();
        if !t.is_empty() {
            return Some(std::path::PathBuf::from(t));
        }
    }
    if let Ok(rt) = std::env::var("HIVRA_RUNTIME_DIR") {
        let t = rt.trim();
        if !t.is_empty() {
            return Some(std::path::PathBuf::from(t).join("mesh.sock"));
        }
    }
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        let t = xdg.trim();
        if !t.is_empty() {
            return Some(std::path::PathBuf::from(t).join("hivra").join("mesh.sock"));
        }
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(std::path::PathBuf::from(home).join(".local").join("state").join("hivra").join("run").join("mesh.sock"))
}

#[cfg(unix)]
pub fn query_mesh_peers_unix(socket_path: &std::path::Path) -> Option<Vec<serde_json::Value>> {
    use std::io::{Read, Write};
    use std::os::unix::net::UnixStream;
    let mut stream = UnixStream::connect(socket_path).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(150)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(150)));
    stream
        .write_all(b"GET /v1/peers HTTP/1.1\r\nHost: hivra.local\r\nConnection: close\r\n\r\n")
        .ok()?;
    let mut raw = String::new();
    let _ = stream.read_to_string(&mut raw);
    let body = raw.split_once("\r\n\r\n")?.1.trim();
    let parsed: serde_json::Value = serde_json::from_str(body).ok()?;
    parsed.get("peers")?.as_array().cloned()
}

#[cfg(not(unix))]
pub fn query_mesh_peers_unix(_socket_path: &std::path::Path) -> Option<Vec<serde_json::Value>> {
    None
}

pub fn read_unified_mesh_roster_fast() -> serde_json::Value {
    let peers = resolve_local_mesh_socket_path()
        .and_then(|sock| query_mesh_peers_unix(&sock))
        .unwrap_or_else(|| {
            let peers_args = vec!["peer".to_string(), "ls".to_string(), "--json".to_string()];
            run_hivra_cli_json(&peers_args)
                .ok()
                .and_then(|v| v.get("peers").and_then(|p| p.as_array()).cloned())
                .unwrap_or_default()
        });
    let moves = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| read_local_moves_from_dir(&std::path::PathBuf::from(h).join(".hivra").join("moves")))
        .unwrap_or_default();
    serde_json::json!({ "peers": peers, "moves": moves })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FeatureFlags {
    #[serde(rename = "shared-memory", default = "default_true")]
    pub shared_memory: bool,
    #[serde(rename = "agent-mesh", default = "default_true")]
    pub agent_mesh: bool,
    #[serde(rename = "cloud-move", default = "default_true")]
    pub cloud_move: bool,
    #[serde(rename = "mcp-server", default = "default_true")]
    pub mcp_server: bool,
    #[serde(rename = "agent-hooks", default = "default_true")]
    pub agent_hooks: bool,
    #[serde(rename = "peer-wake", default = "default_true")]
    pub peer_wake: bool,
    #[serde(rename = "host-mode", default)]
    pub host_mode: bool,
}

impl Default for FeatureFlags {
    fn default() -> Self {
        Self {
            shared_memory: true,
            agent_mesh: true,
            cloud_move: true,
            mcp_server: true,
            agent_hooks: true,
            peer_wake: true,
            host_mode: false,
        }
    }
}

pub fn validate_feature_id(feature: &str) -> Result<&'static str, String> {
    match feature.trim().to_ascii_lowercase().as_str() {
        "shared-memory" | "memory" | "shared_memory" => Ok("shared-memory"),
        "agent-mesh" | "mesh" | "agent_mesh" => Ok("agent-mesh"),
        "cloud-move" | "move" | "cloud_move" => Ok("cloud-move"),
        "mcp-server" | "mcp" | "mcp_server" => Ok("mcp-server"),
        "agent-hooks" | "hooks" | "agent_hooks" => Ok("agent-hooks"),
        "peer-wake" | "wake" | "peer_wake" => Ok("peer-wake"),
        "host-mode" | "host" | "host_mode" => Ok("host-mode"),
        other => Err(format!("Unknown feature '{other}'")),
    }
}

pub fn read_feature_flags_at(home: &std::path::Path) -> FeatureFlags {
    let path = home.join(".hivra").join("features.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return FeatureFlags::default(),
    };
    let parsed: serde_json::Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return FeatureFlags::default(),
    };
    let features_val = parsed.get("features").cloned().unwrap_or(parsed);
    serde_json::from_value::<FeatureFlags>(features_val).unwrap_or_default()
}

pub fn write_feature_flags_at(
    home: &std::path::Path,
    flags: &FeatureFlags,
) -> Result<std::path::PathBuf, String> {
    let hivra_dir = home.join(".hivra");
    std::fs::create_dir_all(&hivra_dir).map_err(|e| e.to_string())?;
    let target = hivra_dir.join("features.json");
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let payload = serde_json::json!({
        "version": 1,
        "features": flags,
        "updatedAt": format!("{now_secs}"),
    });
    let bytes = format!(
        "{}\n",
        serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?
    );
    let tmp = hivra_dir.join(format!(".features.json.tmp.{}", rand::thread_rng().gen::<u64>()));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let _ = std::fs::set_permissions(&hivra_dir, std::fs::Permissions::from_mode(0o700));
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| e.to_string())?;
        f.write_all(bytes.as_bytes()).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
        drop(f);
        std::fs::rename(&tmp, &target).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &target).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            e.to_string()
        })?;
    }
    Ok(target)
}

pub fn set_feature_flag_in_struct(flags: &mut FeatureFlags, feature: &str, enabled: bool) -> Result<&'static str, String> {
    let canonical = validate_feature_id(feature)?;
    match canonical {
        "shared-memory" => flags.shared_memory = enabled,
        "agent-mesh" => flags.agent_mesh = enabled,
        "cloud-move" => flags.cloud_move = enabled,
        "mcp-server" => flags.mcp_server = enabled,
        "agent-hooks" => flags.agent_hooks = enabled,
        "peer-wake" => flags.peer_wake = enabled,
        "host-mode" => flags.host_mode = enabled,
        _ => {}
    }
    Ok(canonical)
}

pub fn build_feature_toggle_args(feature: &str, enabled: bool) -> Result<Vec<String>, String> {
    let canonical = validate_feature_id(feature)?;
    Ok(vec![
        "features".to_string(),
        if enabled { "enable".to_string() } else { "disable".to_string() },
        canonical.to_string(),
        "--json".to_string(),
    ])
}

pub fn build_peer_broadcast_args(body: &str) -> Result<Vec<String>, String> {
    let msg = body.trim();
    if msg.is_empty() || msg.len() > 4096 || msg.chars().any(|c| matches!(c, '\0' | '\r' | '\n')) {
        return Err("Broadcast message must be 1..4096 characters without control characters".to_string());
    }
    Ok(vec![
        "peer".to_string(),
        "broadcast".to_string(),
        "--json".to_string(),
        "--".to_string(),
        msg.to_string(),
    ])
}

pub fn build_mesh_autostart_args(enabled: bool) -> Vec<String> {
    vec![
        "mesh".to_string(),
        "autostart".to_string(),
        if enabled { "enable".to_string() } else { "disable".to_string() },
        "--json".to_string(),
    ]
}

pub fn build_peer_alias_args(alias: &str, peer_id: &str) -> Result<Vec<String>, String> {
    let a = alias.trim().to_ascii_lowercase();
    let p = peer_id.trim();
    if a.is_empty()
        || a.len() > 32
        || a.starts_with('-')
        || !a.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err("Invalid alias (use 1-32 lowercase letters, digits, '-' or '_')".to_string());
    }
    if p.is_empty() || p.starts_with('-') || p.len() > 160 {
        return Err("Invalid peer_id".to_string());
    }
    Ok(vec![
        "peer".to_string(),
        "alias".to_string(),
        "set".to_string(),
        a,
        p.to_string(),
        "--json".to_string(),
    ])
}

pub fn build_agent_invite_args(agent: &str, label: Option<&str>) -> Result<Vec<String>, String> {
    let a = agent.trim().to_ascii_lowercase();
    if a.is_empty()
        || a.len() > 32
        || a.starts_with('-')
        || !a.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err("Invalid agent preset id".to_string());
    }
    let mut args = vec!["peer".to_string(), "invite".to_string(), a];
    if let Some(raw_label) = label {
        let trimmed = raw_label.trim();
        if !trimmed.is_empty() {
            if trimmed.starts_with('-') || trimmed.len() > 64 || trimmed.chars().any(|c| c.is_control()) {
                return Err("Invalid agent label".to_string());
            }
            args.push("--name".to_string());
            args.push(trimmed.to_string());
        }
    }
    args.push("--json".to_string());
    Ok(args)
}

const ALLOWED_BACKFILL_SOURCES: &[&str] = &[
    "all",
    "claude",
    "codex",
    "antigravity",
    "gbrain",
    "cursor",
    "markdown",
    "transcripts",
];

pub fn build_memory_backfill_args(
    sources: &[String],
    include_transcripts: bool,
    custom_path: Option<&str>,
    dry_run: bool,
    max_pages: Option<u32>,
) -> Result<Vec<String>, String> {
    let mut cleaned_sources: Vec<String> = Vec::new();
    for raw in sources {
        let s = raw.trim().to_ascii_lowercase();
        if s.is_empty() {
            continue;
        }
        if !ALLOWED_BACKFILL_SOURCES.contains(&s.as_str()) {
            return Err(format!("Invalid memory backfill source: {raw}"));
        }
        if !cleaned_sources.contains(&s) {
            cleaned_sources.push(s);
        }
    }

    let mut args = vec!["mem".to_string(), "backfill".to_string(), "--json".to_string()];
    if !cleaned_sources.is_empty() {
        args.push("--sources".to_string());
        args.push(cleaned_sources.join(","));
    }
    if include_transcripts {
        args.push("--include-transcripts".to_string());
    }
    if let Some(raw_path) = custom_path {
        let trimmed = raw_path.trim();
        if !trimmed.is_empty() {
            if trimmed.starts_with('-') || trimmed.len() > 512 || trimmed.chars().any(|c| c.is_control()) {
                return Err("Invalid custom folder path".to_string());
            }
            args.push("--path".to_string());
            args.push(trimmed.to_string());
        }
    }
    if let Some(cap) = max_pages {
        if cap == 0 || cap > 500 {
            return Err("max_pages must be between 1 and 500".to_string());
        }
        args.push("--max-pages".to_string());
        args.push(cap.to_string());
    }
    if dry_run {
        args.push("--dry-run".to_string());
    }
    Ok(args)
}

pub fn prepare_memory_backfill_args(
    sources: Option<&[String]>,
    include_transcripts: bool,
    custom_path: Option<&str>,
    dry_run: bool,
    max_pages: Option<u32>,
) -> Result<Vec<String>, String> {
    let Some(raw_sources) = sources else {
        return build_memory_backfill_args(&[], include_transcripts, custom_path, dry_run, max_pages);
    };
    let mut effective: Vec<String> = raw_sources
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if custom_path.map(str::trim).is_some_and(|p| !p.is_empty())
        && !effective.iter().any(|s| s.eq_ignore_ascii_case("markdown"))
    {
        effective.push("markdown".to_string());
    }
    if include_transcripts
        && !effective.iter().any(|s| s.eq_ignore_ascii_case("transcripts"))
    {
        effective.push("transcripts".to_string());
    }
    if effective.is_empty() {
        return Err("Select at least one memory source.".to_string());
    }
    build_memory_backfill_args(&effective, include_transcripts, custom_path, dry_run, max_pages)
}

const ALLOWED_GBRAIN_ACTIONS: &[&str] = &["status", "install", "enable", "disable", "sync", "doctor"];

pub fn build_local_gbrain_args(action: &str, postgres: bool, dry_run: bool) -> Result<Vec<String>, String> {
    let cleaned = action.trim().to_ascii_lowercase();
    if !ALLOWED_GBRAIN_ACTIONS.contains(&cleaned.as_str()) {
        return Err(format!("Unsupported local gbrain action: {action}"));
    }
    let mut args = vec![
        "mem".to_string(),
        "gbrain".to_string(),
        cleaned.clone(),
        "--json".to_string(),
    ];
    if cleaned == "install" && postgres {
        args.push("--postgres".to_string());
    }
    if cleaned == "install" && dry_run {
        args.push("--dry-run".to_string());
    }
    Ok(args)
}

pub fn build_checkpoint_args(goal: Option<&str>, verified: Option<&str>) -> Result<Vec<String>, String> {
    let mut args = vec!["checkpoint".to_string()];
    if let Some(raw_goal) = goal {
        let trimmed = raw_goal.trim();
        if !trimmed.is_empty() {
            if trimmed.starts_with('-') || trimmed.len() > 400 || trimmed.chars().any(|c| c.is_control()) {
                return Err("Invalid checkpoint goal".to_string());
            }
            args.push(trimmed.to_string());
        }
    }
    if let Some(raw_verified) = verified {
        let trimmed = raw_verified.trim();
        if !trimmed.is_empty() {
            if trimmed.len() > 600 || trimmed.chars().any(|c| c.is_control()) {
                return Err("Invalid verified check summary".to_string());
            }
            if trimmed.starts_with('-') {
                args.push(format!("--verified={trimmed}"));
            } else {
                args.push("--verified".to_string());
                args.push(trimmed.to_string());
            }
        }
    }
    args.push("--json".to_string());
    Ok(args)
}

pub fn build_cloud_memory_sync_args(already_enrolled: bool) -> Vec<String> {
    if already_enrolled {
        vec!["mem".to_string(), "sync-cloud".to_string(), "--json".to_string()]
    } else {
        vec![
            "setup".to_string(),
            "--accept-memory-consent".to_string(),
            "--json".to_string(),
        ]
    }
}

fn is_mesh_autostart_enabled_at(home: &std::path::Path) -> bool {
    if cfg!(target_os = "macos") {
        home.join("Library")
            .join("LaunchAgents")
            .join("cloud.hivra.mesh.plist")
            .exists()
    } else if cfg!(windows) {
        home.join("AppData")
            .join("Roaming")
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Startup")
            .join("hivra-mesh.cmd")
            .exists()
    } else {
        home.join(".config")
            .join("systemd")
            .join("user")
            .join("hivra-mesh.service")
            .exists()
    }
}

fn user_home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
}

fn is_executable_candidate(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn find_hivra_cli_binary(home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    let bin_names: &[&str] = if cfg!(windows) {
        &["hivra.cmd", "hivra.exe", "hivra"]
    } else {
        &["hivra"]
    };

    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(path_os) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_os));
    }
    if let Some(h) = home {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".hivra").join("bin"));
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(std::path::PathBuf::from(appdata).join("npm"));
        }
    }
    #[cfg(not(windows))]
    {
        dirs.push(std::path::PathBuf::from("/opt/homebrew/bin"));
        dirs.push(std::path::PathBuf::from("/usr/local/bin"));
    }

    for dir in dirs {
        for name in bin_names {
            let candidate = dir.join(name);
            if is_executable_candidate(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_companion_in_common_paths(name: &str, home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    if let Some(h) = home {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".hivra").join("bin"));
    }
    if let Some(path_os) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_os));
    }
    #[cfg(not(windows))]
    {
        dirs.push(std::path::PathBuf::from("/opt/homebrew/bin"));
        dirs.push(std::path::PathBuf::from("/usr/local/bin"));
    }
    for dir in dirs {
        let candidate = dir.join(name);
        if is_executable_candidate(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn command_first_line(program: &str, args: &[&str]) -> Option<String> {
    let out = silent_command(program).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
    text.lines().next().map(|l| l.trim().to_string()).filter(|s| !s.is_empty())
}

fn detect_local_agents_fast(home: &std::path::Path) -> Vec<String> {
    let mut found = Vec::new();
    let checks: Vec<(&str, bool)> = vec![
        ("Claude Code", home.join(".claude").exists() || home.join(".claude.json").exists()),
        (
            "Claude Desktop",
            home.join("Library").join("Application Support").join("Claude").exists()
                || home.join(".config").join("Claude").exists(),
        ),
        ("Codex", home.join(".codex").exists()),
        ("Cursor", home.join(".cursor").exists()),
        ("Windsurf", home.join(".codeium").join("windsurf").exists()),
        ("Grok CLI", home.join(".grok").exists()),
        (
            "Devin",
            home.join(".config").join("devin").exists()
                || std::env::var_os("APPDATA")
                    .map(|a| std::path::PathBuf::from(a).join("devin").exists())
                    .unwrap_or(false),
        ),
        ("Kiro", home.join(".kiro").exists()),
        ("Factory Droid", home.join(".factory").exists()),
        ("Amp", home.join(".config").join("amp").exists()),
        ("Cline", home.join(".cline").exists()),
        ("Roo Code", home.join(".roo").exists()),
        ("Continue", home.join(".continue").exists()),
        ("Copilot CLI", home.join(".copilot").exists()),
        ("Zed", home.join(".config").join("zed").exists()),
        ("Aider", home.join(".aider.conf.yml").exists()),
        ("OpenCode", home.join(".config").join("opencode").exists()),
        ("OpenHands", home.join(".openhands").exists()),
        ("Gemini CLI", home.join(".gemini").exists()),
        ("T3 Code", home.join(".t3").exists()),
        ("Antigravity", home.join(".gemini").join("antigravity").exists()),
    ];
    for (name, present) in checks {
        if present {
            found.push(name.to_string());
        }
    }
    found
}

fn resolve_xdg_config_dir(home: &std::path::Path, xdg_override: Option<&std::ffi::OsStr>) -> std::path::PathBuf {
    xdg_override
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| home.join(".config"))
}

fn is_shared_memory_enrolled_at(home: &std::path::Path) -> bool {
    let xdg = std::env::var_os("XDG_CONFIG_HOME");
    let config_dir = resolve_xdg_config_dir(home, xdg.as_deref());
    let primary = config_dir.join("hivra").join("brain-link").join("config.json");
    if primary.exists() {
        return true;
    }
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        if std::path::PathBuf::from(appdata).join("hivra").join("brain-link").join("config.json").exists() {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstallStatus {
    pub cli_installed: bool,
    pub cli_path: Option<String>,
    pub cli_version: Option<String>,
    pub node_installed: bool,
    pub node_version: Option<String>,
    pub npm_installed: bool,
    pub sessiond_installed: bool,
    pub sessiond_path: Option<String>,
    pub mesh_running: bool,
    pub mesh_autostart_enabled: bool,
    pub shared_memory_enrolled: bool,
    pub detected_agents: Vec<String>,
    pub features: FeatureFlags,
    pub node_install_hint: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedCliProbe {
    cli_path: Option<String>,
    cli_version: Option<String>,
    node_version: Option<String>,
    npm_installed: bool,
    sessiond_path: Option<String>,
}

static CLI_PROBE_CACHE: OnceLock<Mutex<Option<(Instant, CachedCliProbe)>>> = OnceLock::new();
const CLI_PROBE_CACHE_TTL: Duration = Duration::from_secs(15);

pub fn invalidate_cli_probe_cache() {
    let lock = CLI_PROBE_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        *guard = None;
    }
}

fn probe_cli_tools_cached(home: Option<&std::path::Path>) -> CachedCliProbe {
    let lock = CLI_PROBE_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = lock.lock() {
        if let Some((at, ref cached)) = *guard {
            if at.elapsed() < CLI_PROBE_CACHE_TTL {
                return cached.clone();
            }
        }
    }

    let cli_bin = find_hivra_cli_binary(home);
    let sessiond_name = if cfg!(windows) { "hivra-sessiond.exe" } else { "hivra-sessiond" };
    let sessiond_bin = find_companion_in_common_paths(sessiond_name, home);
    let cli_bin_str = cli_bin.as_ref().map(|p| p.to_string_lossy().to_string());
    let npm_program = if cfg!(windows) { "npm.cmd" } else { "npm" };

    // Run all 3 version probes in parallel so cold probe stays fast.
    let (cli_version, node_version, npm_installed) = std::thread::scope(|s| {
        let cli_handle = s.spawn(|| {
            cli_bin_str
                .as_deref()
                .and_then(|p| command_first_line(p, &["--version"]))
        });
        let node_handle = s.spawn(|| command_first_line("node", &["--version"]));
        let npm_handle = s.spawn(|| command_first_line(npm_program, &["--version"]).is_some());
        (
            cli_handle.join().ok().flatten(),
            node_handle.join().ok().flatten(),
            npm_handle.join().unwrap_or(false),
        )
    });

    let probe = CachedCliProbe {
        cli_path: cli_bin_str,
        cli_version,
        node_version,
        npm_installed,
        sessiond_path: sessiond_bin.map(|p| p.to_string_lossy().to_string()),
    };
    if let Ok(mut guard) = lock.lock() {
        *guard = Some((Instant::now(), probe.clone()));
    }
    probe
}

fn supports_cli_node(version: Option<&str>) -> bool {
    version
        .and_then(|v| v.trim().trim_start_matches('v').split('.').next())
        .and_then(|major| major.parse::<u32>().ok())
        .is_some_and(|major| major >= 20)
}

pub fn detect_cli_install_status() -> CliInstallStatus {
    let home = user_home_dir();
    let tools = probe_cli_tools_cached(home.as_deref());
    let cli_bin = tools.cli_path.clone();
    let cli_version = tools.cli_version;
    let node_version = tools.node_version;
    let npm_installed = tools.npm_installed;
    let sessiond_bin = tools.sessiond_path;

    let mesh_running = resolve_local_mesh_socket_path()
        .map(|sock| {
            query_mesh_peers_unix(&sock).is_some()
                || std::path::PathBuf::from(format!("{}.json", sock.to_string_lossy())).exists()
        })
        .unwrap_or(false);

    let mesh_autostart_enabled = home
        .as_deref()
        .map(is_mesh_autostart_enabled_at)
        .unwrap_or(false);
    let shared_memory_enrolled = home
        .as_deref()
        .map(is_shared_memory_enrolled_at)
        .unwrap_or(false);
    let detected_agents = home
        .as_deref()
        .map(detect_local_agents_fast)
        .unwrap_or_default();
    let features = home
        .as_deref()
        .map(read_feature_flags_at)
        .unwrap_or_default();

    let node_install_hint = if !supports_cli_node(node_version.as_deref()) {
        Some(if cfg!(target_os = "macos") {
            "Install Node.js 20+ via https://nodejs.org or `brew install node`.".to_string()
        } else if cfg!(windows) {
            "Install Node.js 20+ via https://nodejs.org or `winget install OpenJS.NodeJS.LTS`.".to_string()
        } else {
            "Install Node.js 20+ via https://nodejs.org or your Linux package manager.".to_string()
        })
    } else {
        None
    };

    CliInstallStatus {
        cli_installed: cli_bin.is_some(),
        cli_path: cli_bin,
        cli_version,
        node_installed: node_version.is_some(),
        node_version,
        npm_installed,
        sessiond_installed: sessiond_bin.is_some(),
        sessiond_path: sessiond_bin,
        mesh_running,
        mesh_autostart_enabled,
        shared_memory_enrolled,
        detected_agents,
        features,
        node_install_hint,
    }
}

pub fn install_cli_shim_at(
    bin_dir: &std::path::Path,
    cli_entry: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    std::fs::create_dir_all(bin_dir).map_err(|e| e.to_string())?;
    let entry_str = cli_entry.to_string_lossy();
    if entry_str.is_empty() || entry_str.chars().any(|c| c == '\n' || c == '\r' || c == '\0') {
        return Err("Refused invalid CLI entry path containing control characters".to_string());
    }
    #[cfg(windows)]
    {
        if entry_str.chars().any(|c| matches!(c, '%' | '^' | '&' | '|' | '<' | '>' | '!' | '"')) {
            return Err("Refused unsafe metacharacter in Windows CLI shim path".to_string());
        }
        let shim = bin_dir.join("hivra.cmd");
        let body = format!("@echo off\r\nnode \"{entry_str}\" %*\r\n");
        std::fs::write(&shim, body).map_err(|e| e.to_string())?;
        Ok(shim)
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let escaped = entry_str.replace('\'', "'\\''");
        let shim = bin_dir.join("hivra");
        let body = format!("#!/bin/sh\n# Managed by Hivra CLI installer\nexec node '{escaped}' \"$@\"\n");
        std::fs::write(&shim, body).map_err(|e| e.to_string())?;
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| e.to_string())?;
        Ok(shim)
    }
}

fn desktop_cli_entry(home: &std::path::Path) -> Result<std::path::PathBuf, String> {
    if let Ok(local) = std::env::var("HIVRA_CLI_LOCAL_BIN") {
        let path = std::path::PathBuf::from(local.trim());
        if path.is_file() {
            return path.canonicalize().map_err(|e| e.to_string());
        }
    }
    crate::bundled_cli::entry(home).map_err(|e| e.to_string())
}

pub fn install_hivra_cli_one_click() -> serde_json::Value {
    let before = detect_cli_install_status();
    if !supports_cli_node(before.node_version.as_deref()) {
        return serde_json::json!({
            "ok": false, "needsNode": true, "message": "Install Node.js 20 or later to run Hivra CLI.",
            "installHint": before.node_install_hint, "status": before
        });
    }
    let install = || {
        let home = user_home_dir().ok_or("Could not determine user home directory")?;
        let entry = desktop_cli_entry(&home)?;
        let bin = if cfg!(windows) { home.join(".hivra/bin") } else { home.join(".local/bin") };
        install_cli_shim_at(&bin, &entry)
    };
    match install() {
        Ok(shim) => {
            invalidate_cli_probe_cache();
            serde_json::json!({"ok": true, "method": "local-shim", "message": format!("Installed Hivra CLI at {}", shim.display()),
                "shimPath": shim, "status": detect_cli_install_status()})
        }
        Err(err) => serde_json::json!({"ok": false, "message": err, "status": before}),
    }
}

pub(crate) fn parse_cli_json_output(
    success: bool,
    status_display: &str,
    stdout: &str,
    stderr: &str,
) -> Result<serde_json::Value, String> {
    if !stdout.is_empty() {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(stdout) {
            if success || parsed.is_object() {
                return Ok(parsed);
            }
        }
    }
    if !success {
        return Err(if !stderr.is_empty() {
            stderr.to_string()
        } else if !stdout.is_empty() {
            stdout.to_string()
        } else {
            format!("hivra CLI exited with status {status_display}")
        });
    }
    serde_json::from_str(stdout)
        .map_err(|e| format!("Invalid JSON from hivra CLI: {e}"))
}

pub fn run_hivra_cli_json(args: &[String]) -> Result<serde_json::Value, String> {
    let home = user_home_dir();
    let output = if let Some(bin) = find_hivra_cli_binary(home.as_deref()) {
        silent_command(&bin).args(args).output()
    } else {
        let home = home.as_deref().ok_or("Could not determine user home directory")?;
        silent_command("node").arg(desktop_cli_entry(home)?).args(args).output()
    }
    .map_err(|e| format!("Failed to invoke hivra CLI: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    parse_cli_json_output(output.status.success(), &output.status.to_string(), &stdout, &stderr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_cli_requires_node_twenty_or_later() {
        assert!(!supports_cli_node(None));
        assert!(!supports_cli_node(Some("v18.20.0")));
        assert!(supports_cli_node(Some("v20.0.0")));
    }

    #[test]
    fn pairing_code_mask_hides_middle_characters() {
        let code = generate_pairing_code();
        assert_eq!(code.len(), 9);
        let hint = mask_pairing_code(&code);
        assert!(hint.contains("**-**"));
        assert_ne!(hint, code);
    }

    #[test]
    fn windows_lid_closed_commands_set_lidaction_zero_and_restore_one() {
        let enable = windows_lid_closed_commands(true);
        assert!(enable.iter().any(|c| c.contains(&"LIDACTION") && c.contains(&"0")));
        assert!(enable.iter().any(|c| c.contains(&"monitor-timeout-ac") && c.contains(&"1")));

        let restore = windows_restore_power_commands();
        assert!(restore.iter().any(|c| c.contains(&"LIDACTION") && c.contains(&"1")));
    }

    #[test]
    fn loopback_udp_discovery_round_trip_finds_local_beacon() {
        let responder = UdpSocket::bind("127.0.0.1:0").expect("bind responder");
        let port = responder.local_addr().unwrap().port();
        responder.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

        let handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            if let Ok((len, sender)) = responder.recv_from(&mut buf) {
                let probe: DiscoverProbe = serde_json::from_slice(&buf[..len]).unwrap();
                let beacon = HostBeacon {
                    protocol: HIVRA_LAN_PROTOCOL.to_string(),
                    kind: "host-beacon".to_string(),
                    nonce: probe.nonce,
                    node_id: "node-rust-test".to_string(),
                    name: "Old-Windows-Laptop".to_string(),
                    hostname: "old-laptop".to_string(),
                    platform: "windows".to_string(),
                    arch: "x86_64".to_string(),
                    daemon_port: DEFAULT_DAEMON_PORT,
                    ssh_port: 22,
                    lan_addresses: vec!["192.168.1.42".to_string()],
                    pairing_hint: "AB**-**34".to_string(),
                    capabilities: HostCapabilities {
                        cpu_cores: 8,
                        memory_gb: 16,
                        docker_available: true,
                        wsl_available: true,
                        lid_closed_awake: true,
                    },
                };
                let bytes = serde_json::to_vec(&beacon).unwrap();
                let _ = responder.send_to(&bytes, sender);
            }
        });

        let scan_started = Instant::now();
        let discovered = discover_lan_hosts_on(1500, port, &["127.0.0.1"]);
        let _ = handle.join();

        assert_eq!(discovered.len(), 1);
        assert!(scan_started.elapsed() < Duration::from_millis(900));
        assert_eq!(discovered[0].node_id, "node-rust-test");
        assert_eq!(discovered[0].name, "Old-Windows-Laptop");
        assert_eq!(discovered[0].pairing_hint, "AB**-**34");
        assert!(discovered[0].capabilities.lid_closed_awake);
    }

    #[test]
    fn host_enable_deep_link_parser_validates_hub_and_claim_prefix() {
        let valid = Url::parse(
            "hivra://host/enable?hub=https%3A%2F%2Fhivra.cloud&claim=hvc_valid_claim_token_999&lid_closed=1&commands=1&screen=0&name=OldWin"
        ).unwrap();
        let parsed = parse_host_enable_deep_link(&valid).expect("should parse valid https deep link");
        assert_eq!(parsed.hub_url, "https://hivra.cloud");
        let untrusted = Url::parse(
            "hivra://host/enable?hub=https%3A%2F%2Fattacker.example&claim=hvc_valid_claim_token_999"
        ).unwrap();
        assert!(parse_host_enable_deep_link(&untrusted).is_none());

        let local = HostSettings {
            allow_remote_commands: false,
            allow_screen_stream: false,
            allow_agents: true,
            ..HostSettings::default()
        };
        let remote = HostSettings {
            allow_remote_commands: true,
            allow_screen_stream: true,
            allow_agents: false,
            ..HostSettings::default()
        };
        let clamped = clamp_remote_settings(&local, remote);
        assert!(!clamped.allow_remote_commands);
        assert!(!clamped.allow_screen_stream);
        assert!(!clamped.allow_agents);
        assert_eq!(parsed.claim_token, "hvc_valid_claim_token_999");
        assert!(parsed.settings.lid_closed_awake);
        assert!(parsed.settings.allow_remote_commands);
        assert!(!parsed.settings.allow_screen_stream);
        assert_eq!(parsed.name.as_deref(), Some("OldWin"));

        let insecure = Url::parse("hivra://host/enable?hub=http%3A%2F%2Fexample.com&claim=hvc_valid_claim_token_999").unwrap();
        assert!(parse_host_enable_deep_link(&insecure).is_none());

        let bad_token = Url::parse("hivra://host/enable?hub=https%3A%2F%2Fhivra.cloud&claim=bad").unwrap();
        assert!(parse_host_enable_deep_link(&bad_token).is_none());
    }

    #[test]
    fn agents_connect_deep_link_and_config_installer_preserve_existing_servers() {
        let valid = Url::parse(
            "hivra://agents/connect?hub=https%3A%2F%2Fhivra.cloud&code=hvx_0123456789abcdef0123456789"
        ).unwrap();
        let parsed = parse_agents_connect_deep_link(&valid).expect("valid agents connect deep link");
        assert_eq!(parsed.hub_url, "https://hivra.cloud");
        assert_eq!(parsed.exchange_code, "hvx_0123456789abcdef0123456789");

        let insecure = Url::parse("hivra://agents/connect?hub=http%3A%2F%2Fexample.com&code=hvx_0123456789abcdef0123456789").unwrap();
        assert!(parse_agents_connect_deep_link(&insecure).is_none());

        let tmp = std::env::temp_dir().join(format!("hivra-agents-test-{}", rand::thread_rng().gen::<u64>()));
        let t3_dir = tmp.join(".t3");
        let codex_dir = tmp.join(".codex");
        let cursor_dir = tmp.join(".cursor");
        std::fs::create_dir_all(&t3_dir).unwrap();
        std::fs::create_dir_all(&codex_dir).unwrap();
        std::fs::create_dir_all(&cursor_dir).unwrap();
        std::fs::write(
            t3_dir.join("mcp.json"),
            r#"{"mcpServers":{"other":{"command":"node","args":["other.js"]}}}"#,
        ).unwrap();
        std::fs::write(
            codex_dir.join("config.toml"),
            "model = \"gpt-5\"\n\n[mcp_servers.other]\ncommand = \"echo\"\n",
        ).unwrap();

        let installed = install_coding_agents_at(&tmp, "https://hivra.cloud", "hvu_test_secret_token").unwrap();
        assert!(installed.contains(&"T3 Code".to_string()));
        assert!(installed.contains(&"Codex".to_string()));
        assert!(installed.contains(&"Cursor".to_string()));

        let t3_json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(t3_dir.join("mcp.json")).unwrap()
        ).unwrap();
        assert!(t3_json["mcpServers"]["other"].is_object());
        assert_eq!(t3_json["mcpServers"]["hivra"]["command"], "node");

        let codex_toml = std::fs::read_to_string(codex_dir.join("config.toml")).unwrap();
        assert!(codex_toml.contains("[mcp_servers.other]"));
        assert!(codex_toml.contains("[mcp_servers.hivra]"));
        assert!(tmp.join(".agents").join("skills").join("hivra-hub").join("SKILL.md").exists());
        assert!(tmp.join(".hivra").join("cli.json").exists());

        // Second run is idempotent and preserves existing servers cleanly.
        let reinstalled = install_coding_agents_at(&tmp, "https://hivra.cloud", "hvu_test_secret_token").unwrap();
        assert_eq!(reinstalled, installed);
        let t3_json_after: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(t3_dir.join("mcp.json")).unwrap()
        ).unwrap();
        assert!(t3_json_after["mcpServers"]["other"].is_object());
        assert_eq!(t3_json_after["mcpServers"]["hivra"]["command"], "node");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn poll_delay_accelerates_after_command_and_backs_off_on_errors() {
        assert_eq!(next_poll_delay(0, true), Duration::from_millis(250));
        assert_eq!(next_poll_delay(3, true), Duration::from_millis(250));
        assert_eq!(next_poll_delay(0, false), Duration::from_secs(2));
        assert_eq!(next_poll_delay(1, false), Duration::from_secs(4));
        assert_eq!(next_poll_delay(2, false), Duration::from_secs(8));
        assert_eq!(next_poll_delay(3, false), Duration::from_secs(16));
        assert_eq!(next_poll_delay(4, false), Duration::from_secs(30));
        assert_eq!(next_poll_delay(10, false), Duration::from_secs(30));
    }

    #[test]
    fn shell_with_timeout_completes_caps_output_and_enforces_timeout() {
        let ok = run_shell_with_timeout("echo hello-hivra", Duration::from_secs(5));
        assert_eq!(ok.status, "completed");
        assert_eq!(ok.exit_code, 0);
        assert!(ok.stdout.contains("hello-hivra"));

        let slow_cmd = if cfg!(target_os = "windows") { "ping -n 20 127.0.0.1" } else { "sleep 15" };
        let start = Instant::now();
        let timed = run_shell_with_timeout(slow_cmd, Duration::from_millis(150));
        assert_eq!(timed.status, "timed_out");
        assert!(start.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn host_mode_responder_honors_lan_discoverable_and_stops_promptly() {
        let manager = HostModeManager::new();
        let status = manager.enable(Some("TestHost".into()), false).expect("enable host mode");
        assert!(status.enabled);
        let port = status.discovery_port;

        let found_when_enabled = discover_lan_hosts_on(400, port, &["127.0.0.1"]);
        assert_eq!(found_when_enabled.len(), 1);
        assert_eq!(found_when_enabled[0].name, "TestHost");

        let mut hidden = status.settings;
        hidden.lan_discoverable = false;
        manager.update_settings(hidden);
        let found_when_hidden = discover_lan_hosts_on(250, port, &["127.0.0.1"]);
        assert!(found_when_hidden.is_empty());

        let stop_start = Instant::now();
        let stopped = manager.disable();
        assert!(!stopped.enabled);
        assert!(stop_start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn native_memory_detection_and_cached_capabilities_are_fast() {
        let mem = detect_system_memory_gb();
        assert!(mem >= 1);
        let first = collect_capabilities_cached(true);
        assert!(first.cpu_cores >= 1);
        assert_eq!(first.memory_gb, mem);
        let started = Instant::now();
        let second = collect_capabilities_cached(false);
        assert!(started.elapsed() < Duration::from_millis(5), "cached capability read took {:?}", started.elapsed());
        assert_eq!(second.memory_gb, first.memory_gb);
        assert!(!second.lid_closed_awake);
    }

    #[test]
    fn lan_discovery_exits_early_after_beacon_quiet_grace() {
        let responder = UdpSocket::bind("127.0.0.1:0").expect("bind responder");
        let port = responder.local_addr().unwrap().port();
        responder.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

        let handle = thread::spawn(move || {
            let mut buf = [0u8; 2048];
            if let Ok((len, sender)) = responder.recv_from(&mut buf) {
                let probe: DiscoverProbe = serde_json::from_slice(&buf[..len]).unwrap();
                let beacon = HostBeacon {
                    protocol: HIVRA_LAN_PROTOCOL.to_string(),
                    kind: "host-beacon".to_string(),
                    nonce: probe.nonce,
                    node_id: "node-fast-test".to_string(),
                    name: "Fast-Host".to_string(),
                    hostname: "fast-host".to_string(),
                    platform: "linux".to_string(),
                    arch: "x86_64".to_string(),
                    daemon_port: DEFAULT_DAEMON_PORT,
                    ssh_port: 22,
                    lan_addresses: vec!["127.0.0.1".to_string()],
                    pairing_hint: "FA**-**ST".to_string(),
                    capabilities: HostCapabilities {
                        cpu_cores: 4,
                        memory_gb: 8,
                        docker_available: false,
                        wsl_available: false,
                        lid_closed_awake: true,
                    },
                };
                let bytes = serde_json::to_vec(&beacon).unwrap();
                let _ = responder.send_to(&bytes, sender);
            }
        });

        let started = Instant::now();
        let discovered = discover_lan_hosts_on(2_500, port, &["127.0.0.1"]);
        let elapsed = started.elapsed();
        let _ = handle.join();

        assert_eq!(discovered.len(), 1);
        assert!(elapsed < Duration::from_millis(900), "expected early exit, took {elapsed:?}");
    }

    #[test]
    fn unified_setup_and_move_arg_builders_validate_inputs() {
        let no_mcp = build_unified_setup_args("workspace-coop", false, true).unwrap();
        assert!(no_mcp.contains(&"--no-mcp".to_string()));
        assert!(no_mcp.contains(&"--accept-memory-consent".to_string()));
        assert!(build_unified_setup_args("root-admin", true, false).is_err());

        let move_args = build_agent_move_args("cloud", "delegate", Some("comp-1"), Some("/tmp/repo")).unwrap();
        assert_eq!(move_args[0], "move");
        assert_eq!(move_args[1], "cloud");
        assert!(move_args.contains(&"delegate".to_string()));
        assert!(build_agent_move_args("mars", "transfer", None, None).is_err());
        assert!(build_agent_move_args("cloud", "transfer", Some("--evil"), None).is_err());

        let send_args = build_peer_send_args("local:codex:app", "sync check").unwrap();
        assert_eq!(send_args[0], "peer");
        assert_eq!(send_args[1], "send");
        assert!(build_peer_send_args("--evil", "hi").is_err());
        assert!(build_peer_send_args("local:codex:app", "   ").is_err());
    }

    #[test]
    fn fast_local_moves_reader_parses_and_sorts_newest_first() {
        let dir = std::env::temp_dir().join(format!("hivra-moves-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("m1.json"),
            r#"{"move_id":"m1","updated_at":"2026-12-04T10:00:00Z","state":"active"}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("m2.json"),
            r#"{"move_id":"m2","updated_at":"2026-12-04T12:00:00Z","state":"active"}"#,
        )
        .unwrap();
        let moves = read_local_moves_from_dir(&dir);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(moves.len(), 2);
        assert_eq!(moves[0].get("move_id").and_then(|v| v.as_str()), Some("m2"));
    }

    #[test]
    fn feature_flags_round_trip_and_validation() {
        let dir = std::env::temp_dir().join(format!("hivra-feat-test-{}", rand::thread_rng().gen::<u64>()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let defaults = read_feature_flags_at(&dir);
        assert!(defaults.shared_memory);
        assert!(defaults.agent_mesh);
        assert!(!defaults.host_mode);

        let mut updated = defaults.clone();
        assert_eq!(set_feature_flag_in_struct(&mut updated, "mcp", false).unwrap(), "mcp-server");
        assert_eq!(set_feature_flag_in_struct(&mut updated, "host-mode", true).unwrap(), "host-mode");
        assert!(set_feature_flag_in_struct(&mut updated, "not-a-feature", true).is_err());

        write_feature_flags_at(&dir, &updated).unwrap();
        let reloaded = read_feature_flags_at(&dir);
        assert!(!reloaded.mcp_server);
        assert!(reloaded.host_mode);
        assert!(reloaded.shared_memory);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cli_shim_installer_creates_executable_wrapper() {
        let dir = std::env::temp_dir().join(format!("hivra-shim-test-{}", rand::thread_rng().gen::<u64>()));
        let bin_dir = dir.join("bin");
        let fake_entry = dir.join("hivra.mjs");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&fake_entry, "#!/usr/bin/env node\n").unwrap();

        let shim = install_cli_shim_at(&bin_dir, &fake_entry).unwrap();
        assert!(shim.exists());
        let body = std::fs::read_to_string(&shim).unwrap();
        assert!(body.contains("hivra.mjs"));
        assert!(is_executable_candidate(&shim));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn feature_toggle_and_broadcast_arg_builders_validate_inputs() {
        let en = build_feature_toggle_args("memory", true).unwrap();
        assert_eq!(en, vec!["features", "enable", "shared-memory", "--json"]);
        let dis = build_feature_toggle_args("peer-wake", false).unwrap();
        assert_eq!(dis, vec!["features", "disable", "peer-wake", "--json"]);
        assert!(build_feature_toggle_args("--evil", true).is_err());

        let bc = build_peer_broadcast_args("Syncing main branch").unwrap();
        assert_eq!(bc, vec!["peer", "broadcast", "--json", "--", "Syncing main branch"]);
        assert!(build_peer_broadcast_args("   ").is_err());
    }

    #[test]
    fn cli_probe_cache_is_fast_and_invalidates_cleanly() {
        invalidate_cli_probe_cache();
        let _first = detect_cli_install_status();
        let started = Instant::now();
        let second = detect_cli_install_status();
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "cached detect_cli_install_status took {:?}",
            started.elapsed()
        );
        assert_eq!(second.features.shared_memory, read_feature_flags_at(&user_home_dir().unwrap_or_else(std::env::temp_dir)).shared_memory);
        invalidate_cli_probe_cache();
    }

    #[test]
    fn mesh_autostart_and_alias_arg_builders_validate_inputs() {
        assert_eq!(
            build_mesh_autostart_args(true),
            vec!["mesh", "autostart", "enable", "--json"]
        );
        assert_eq!(
            build_mesh_autostart_args(false),
            vec!["mesh", "autostart", "disable", "--json"]
        );
        let ok_alias = build_peer_alias_args("Reviewer", "cloud:codex:box-1").unwrap();
        assert_eq!(
            ok_alias,
            vec!["peer", "alias", "set", "reviewer", "cloud:codex:box-1", "--json"]
        );
        assert!(build_peer_alias_args("--evil", "cloud:codex:box-1").is_err());
        assert!(build_peer_alias_args("bad alias!", "cloud:codex:box-1").is_err());
        assert!(build_peer_alias_args("ok", "--evil").is_err());
    }

    #[test]
    fn fast_capabilities_hit_returns_immediately_after_warm() {
        let warm = collect_capabilities_cached(true);
        let started = Instant::now();
        let fast = try_collect_capabilities_fast(false).expect("fast cache hit");
        assert!(started.elapsed() < Duration::from_millis(1));
        assert_eq!(fast.cpu_cores, warm.cpu_cores);
        assert_eq!(fast.memory_gb, warm.memory_gb);
        assert!(!fast.lid_closed_awake);
    }

    #[test]
    fn encode_jpeg_data_url_matches_standard_base64_with_prefix() {
        let sample = b"\xff\xd8\xff\xe0hivra-jpeg-bytes";
        let expected = format!("data:image/jpeg;base64,{}", BASE64.encode(sample));
        assert_eq!(encode_jpeg_data_url(sample), expected);
    }

    #[test]
    fn adaptive_wait_step_ramps_and_clamps_to_remaining() {
        let long = Duration::from_secs(10);
        assert_eq!(adaptive_wait_step(Duration::from_millis(1), long), Duration::from_millis(2));
        assert_eq!(adaptive_wait_step(Duration::from_millis(2), long), Duration::from_millis(4));
        assert_eq!(adaptive_wait_step(Duration::from_millis(4), long), Duration::from_millis(8));
        assert_eq!(adaptive_wait_step(Duration::from_millis(8), long), Duration::from_millis(15));
        assert_eq!(adaptive_wait_step(Duration::from_millis(15), long), Duration::from_millis(25));
        assert_eq!(adaptive_wait_step(Duration::from_millis(25), long), Duration::from_millis(25));
        assert_eq!(adaptive_wait_step(Duration::from_millis(8), Duration::from_millis(5)), Duration::from_millis(5));
    }

    #[test]
    fn encode_hex_bytes_formats_lowercase_hex() {
        assert_eq!(encode_hex_bytes(&[0x00, 0x0a, 0x7f, 0xff]), "000a7fff");
    }

    #[test]
    fn poll_envelope_parses_wrapped_and_flat_payloads() {
        let wrapped: PollEnvelope = serde_json::from_str(
            r#"{"data":{"settings":{"allowRemoteCommands":false},"command":{"id":"cmd-1","kind":"shell","command":"ls","timeoutSeconds":30}}}"#,
        )
        .unwrap();
        let (ws, wc) = wrapped.into_parts();
        assert!(!ws.unwrap().allow_remote_commands);
        let cmd = wc.unwrap();
        assert_eq!(cmd.id, "cmd-1");
        assert_eq!(cmd.kind, "shell");
        assert_eq!(cmd.command, "ls");
        assert_eq!(cmd.timeout_seconds, Some(30));

        let flat: PollEnvelope = serde_json::from_str(
            r#"{"command":{"id":"cmd-2","command":"pwd"}}"#,
        )
        .unwrap();
        let (fs, fc) = flat.into_parts();
        assert!(fs.is_none());
        let cmd2 = fc.unwrap();
        assert_eq!(cmd2.id, "cmd-2");
        assert_eq!(cmd2.kind, "shell");
    }

    #[test]
    fn command_result_serializes_expected_camel_case_contract() {
        let res = CommandResult {
            status: "completed",
            exit_code: 0,
            stdout: "ok".into(),
            stderr: String::new(),
            result_json: None,
        };
        let v = serde_json::to_value(&res).unwrap();
        assert_eq!(v["status"], "completed");
        assert_eq!(v["exitCode"], 0);
        assert!(v.get("resultJson").is_none());

        let shot = CommandResult {
            status: "completed",
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
            result_json: Some(ScreenshotResultJson {
                image_data_url: "data:image/jpeg;base64,AA==".into(),
                bytes: 1,
            }),
        };
        let sv = serde_json::to_value(&shot).unwrap();
        assert_eq!(sv["resultJson"]["imageDataUrl"], "data:image/jpeg;base64,AA==");
        assert_eq!(sv["resultJson"]["bytes"], 1);
    }

    #[test]
    fn poll_delay_with_idle_steps_to_five_seconds_when_idle() {
        assert_eq!(next_poll_delay_with_idle(0, true, Duration::from_secs(120)), Duration::from_millis(250));
        assert_eq!(next_poll_delay_with_idle(0, false, Duration::from_secs(10)), Duration::from_secs(2));
        assert_eq!(next_poll_delay_with_idle(0, false, Duration::from_secs(60)), Duration::from_secs(5));
        assert_eq!(next_poll_delay_with_idle(2, false, Duration::from_secs(120)), Duration::from_secs(8));
    }

    #[test]
    fn bytes_to_capped_utf8_zero_copy_and_truncates_safely() {
        let ascii = b"hello world".to_vec();
        assert_eq!(bytes_to_capped_utf8(ascii, 64), "hello world");

        let long = "🚀".repeat(20).into_bytes();
        assert_eq!(bytes_to_capped_utf8(long, 5), "🚀🚀🚀🚀🚀");

        let invalid = vec![0xff, b'a', b'b'];
        assert_eq!(bytes_to_capped_utf8(invalid, 10), "�ab");
    }

    #[test]
    fn token_and_claim_envelopes_parse_wrapped_and_flat_responses() {
        let wrapped_cli: CliTokenEnvelope =
            serde_json::from_str(r#"{"data":{"token":"hvu_abc"}}"#).unwrap();
        assert_eq!(wrapped_cli.into_token().as_deref(), Some("hvu_abc"));
        let flat_cli: CliTokenEnvelope =
            serde_json::from_str(r#"{"token":"hvu_xyz"}"#).unwrap();
        assert_eq!(flat_cli.into_token().as_deref(), Some("hvu_xyz"));

        let wrapped_claim: ClaimTokenEnvelope =
            serde_json::from_str(r#"{"data":{"heartbeatToken":"hvn_123"}}"#).unwrap();
        assert_eq!(wrapped_claim.into_heartbeat_token().as_deref(), Some("hvn_123"));
        let bad_claim: ClaimTokenEnvelope =
            serde_json::from_str(r#"{"heartbeatToken":"invalid"}"#).unwrap();
        assert_eq!(bad_claim.into_heartbeat_token(), None);
    }

    #[test]
    fn parse_windows_base64_capture_line_extracts_exact_bytes_and_data_url() {
        let parsed = parse_windows_base64_capture_line("1234:AQIDBA==\r\n").expect("valid line");
        assert_eq!(parsed.0, 1234);
        assert_eq!(parsed.1, "data:image/jpeg;base64,AQIDBA==");
        assert_eq!(parse_windows_base64_capture_line("0:AQID"), None);
        assert_eq!(parse_windows_base64_capture_line("bad"), None);
    }

    #[test]
    fn linux_capture_tool_order_prefers_piped_tools_per_display_server() {
        assert_eq!(
            linux_capture_tool_order(true),
            &[
                LinuxCaptureTool::Grim,
                LinuxCaptureTool::Maim,
                LinuxCaptureTool::Import,
                LinuxCaptureTool::Scrot,
            ]
        );
        assert_eq!(
            linux_capture_tool_order(false),
            &[
                LinuxCaptureTool::Maim,
                LinuxCaptureTool::Import,
                LinuxCaptureTool::Scrot,
                LinuxCaptureTool::Grim,
            ]
        );
    }

    #[test]
    fn parse_windows_worker_response_handles_success_and_error_lines() {
        let ok = parse_windows_worker_response("42:AQID\r\n").expect("valid worker response");
        assert_eq!(ok.0, 42);
        assert_eq!(ok.1, "data:image/jpeg;base64,AQID");

        let err = parse_windows_worker_response("ERR:Access denied\r\n").unwrap_err();
        assert_eq!(err, "Access denied");

        assert!(parse_windows_worker_response("ERR:\n").is_err());
        assert!(parse_windows_worker_response("malformed").is_err());
    }

    #[test]
    fn agent_invite_arg_builder_and_ecosystem_detection() {
        let args = build_agent_invite_args("grok-bot", Some("Grok Research")).unwrap();
        assert_eq!(args, vec!["peer", "invite", "grok-bot", "--name", "Grok Research", "--json"]);
        let plain = build_agent_invite_args("devin", None).unwrap();
        assert_eq!(plain, vec!["peer", "invite", "devin", "--json"]);
        assert!(build_agent_invite_args("--evil", None).is_err());
        assert!(build_agent_invite_args("grok-bot", Some("--flag")).is_err());

        let tmp = std::env::temp_dir().join(format!("hivra-eco-detect-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join(".grok")).unwrap();
        std::fs::create_dir_all(tmp.join(".config").join("devin")).unwrap();
        std::fs::create_dir_all(tmp.join(".kiro")).unwrap();
        std::fs::create_dir_all(tmp.join(".factory")).unwrap();
        let detected = detect_local_agents_fast(&tmp);
        assert!(detected.contains(&"Grok CLI".to_string()));
        assert!(detected.contains(&"Devin".to_string()));
        assert!(detected.contains(&"Kiro".to_string()));
        assert!(detected.contains(&"Factory Droid".to_string()));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn memory_backfill_arg_builder_validates_sources_and_paths() {
        let args = build_memory_backfill_args(
            &["claude".to_string(), "codex".to_string()],
            true,
            Some("/tmp/my-notes"),
            true,
            Some(120),
        )
        .unwrap();
        assert_eq!(
            args,
            vec![
                "mem",
                "backfill",
                "--json",
                "--sources",
                "claude,codex",
                "--include-transcripts",
                "--path",
                "/tmp/my-notes",
                "--max-pages",
                "120",
                "--dry-run"
            ]
        );

        let minimal = build_memory_backfill_args(&[], false, None, false, None).unwrap();
        assert_eq!(minimal, vec!["mem", "backfill", "--json"]);

        assert!(build_memory_backfill_args(&["--evil".to_string()], false, None, true, None).is_err());
        assert!(build_memory_backfill_args(&[], false, Some("--flag"), true, None).is_err());
        assert!(build_memory_backfill_args(&[], false, None, true, Some(0)).is_err());
        assert!(build_memory_backfill_args(&[], false, None, true, Some(999)).is_err());
    }

    #[test]
    fn local_gbrain_and_checkpoint_arg_builders_validate_inputs() {
        assert_eq!(
            build_local_gbrain_args("install", false, false).unwrap(),
            vec!["mem", "gbrain", "install", "--json"]
        );
        assert_eq!(
            build_local_gbrain_args("install", true, true).unwrap(),
            vec!["mem", "gbrain", "install", "--json", "--postgres", "--dry-run"]
        );
        assert!(build_local_gbrain_args("rm-rf", false, false).is_err());

        assert_eq!(
            build_checkpoint_args(Some("Ship Wave 1"), Some("68/68 passed")).unwrap(),
            vec!["checkpoint", "Ship Wave 1", "--verified", "68/68 passed", "--json"]
        );
        assert!(build_checkpoint_args(Some("--flag-inject"), None).is_err());
        assert!(build_checkpoint_args(Some("bad\nline"), None).is_err());

        assert_eq!(
            build_cloud_memory_sync_args(false),
            vec!["setup", "--accept-memory-consent", "--json"]
        );
        assert_eq!(
            build_cloud_memory_sync_args(true),
            vec!["mem", "sync-cloud", "--json"]
        );
    }

    #[test]
    fn wave3a_shim_deep_link_toml_and_json_hardening() {
        let tmp = std::env::temp_dir().join(format!("hivra-w3a-rust-{}", rand::thread_rng().gen::<u64>()));
        std::fs::create_dir_all(&tmp).unwrap();

        // 1. CLI shim safely quotes shell metacharacters and rejects control chars
        let evil_entry = tmp.join("bin'$(id)");
        let shim = install_cli_shim_at(&tmp, &evil_entry).unwrap();
        let shim_text = std::fs::read_to_string(&shim).unwrap();
        #[cfg(not(windows))]
        assert!(shim_text.contains("exec node '") && !shim_text.contains("exec node \""));
        assert!(install_cli_shim_at(&tmp, std::path::Path::new("/tmp/bad\nline")).is_err());

        // 2. Deep links reject path/query/credential pollution on hub URL and canonicalize origin
        let bad_link = Url::parse("hivra://host/enable?hub=https://hivra.cloud/evil?x=1&claim=hvc_1234567890abcdef").unwrap();
        assert!(parse_host_enable_deep_link(&bad_link).is_none());
        let good_link = Url::parse("hivra://host/enable?hub=https://hivra.cloud/&claim=hvc_1234567890abcdef").unwrap();
        let parsed = parse_host_enable_deep_link(&good_link).unwrap();
        assert_eq!(parsed.hub_url, "https://hivra.cloud");

        // 3. Codex TOML upsert preserves commented section headers and cleans hivra sub-tables
        let toml_path = tmp.join("config.toml");
        std::fs::write(
            &toml_path,
            "[mcp_servers.hivra]\ncommand = \"old\"\n\n[mcp_servers.hivra.env]\nFOO = \"1\"\n\n[mcp_servers.other] # keep me\ncommand = \"npx\"\n",
        )
        .unwrap();
        upsert_codex_toml_server(&toml_path, std::path::Path::new("hivra.mjs")).unwrap();
        let updated_toml = std::fs::read_to_string(&toml_path).unwrap();
        assert!(updated_toml.contains("[mcp_servers.other] # keep me"));
        assert!(!updated_toml.contains("[mcp_servers.hivra.env]"));

        // 4. JSON upsert refuses to wipe unparseable/JSONC config files
        let bad_json = tmp.join("mcp.json");
        std::fs::write(&bad_json, "{ /* user comment */ \"mcpServers\": {} }").unwrap();
        assert!(upsert_json_mcp_server(&bad_json, std::path::Path::new("hivra.mjs")).is_err());
        assert!(std::fs::read_to_string(&bad_json).unwrap().contains("user comment"));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn hub_url_rejects_smuggling_and_allows_self_hosted_origin() {
        let with_path = Url::parse(
            "hivra://host/enable?hub=https%3A%2F%2Fhivra.cloud%2Fevil&claim=hvc_valid_claim_token_999",
        ).unwrap();
        assert!(parse_host_enable_deep_link(&with_path).is_none());

        let with_port = Url::parse(
            "hivra://host/enable?hub=https%3A%2F%2Fhivra.cloud%3A8443&claim=hvc_valid_claim_token_999",
        ).unwrap();
        assert!(parse_host_enable_deep_link(&with_port).is_none());

        let with_userinfo = Url::parse(
            "hivra://host/enable?hub=https%3A%2F%2Fuser%40hivra.cloud&claim=hvc_valid_claim_token_999",
        ).unwrap();
        assert!(parse_host_enable_deep_link(&with_userinfo).is_none());

        let self_hosted = Url::parse("https://hub.example.internal:8443").unwrap();
        let link = Url::parse(
            "hivra://host/enable?hub=https%3A%2F%2Fhub.example.internal%3A8443&claim=hvc_valid_claim_token_999",
        ).unwrap();
        let parsed = parse_host_enable_deep_link_with_allowed(&link, Some(&self_hosted))
            .expect("self-hosted origin matching shell.connection should be accepted");
        assert_eq!(parsed.hub_url, "https://hub.example.internal:8443");
    }

    #[test]
    fn config_installers_preserve_jsonc_and_commented_toml_headers() {
        let tmp = std::env::temp_dir().join(format!("hivra-cfg-reg-{}", rand::thread_rng().gen::<u64>()));
        std::fs::create_dir_all(&tmp).unwrap();
        let jsonc = tmp.join("mcp.json");
        let original = "// user comment\n{\"mcpServers\": {\"keep\": {}}}";
        std::fs::write(&jsonc, original).unwrap();
        assert!(upsert_json_mcp_server(&jsonc, std::path::Path::new("hivra.mjs")).is_err());
        assert_eq!(std::fs::read_to_string(&jsonc).unwrap(), original);

        let toml = tmp.join("config.toml");
        std::fs::write(
            &toml,
            "[mcp_servers.hivra]\ncommand = \"old\"\n\n[mcp_servers.other] # inline comment\ncommand = \"keep\"\n",
        ).unwrap();
        upsert_codex_toml_server(&toml, std::path::Path::new("hivra.mjs")).unwrap();
        let updated = std::fs::read_to_string(&toml).unwrap();
        assert!(updated.contains("[mcp_servers.other] # inline comment"));
        assert!(updated.contains("command = \"keep\""));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn remote_command_validates_id_and_rejects_unknown_kind() {
        assert!(is_safe_command_id("cmd_123-abc"));
        assert!(!is_safe_command_id("../evil"));
        assert!(!is_safe_command_id(""));

        let res = execute_remote_command("unknown_kind", "echo hi", &HostSettings::default(), Duration::from_secs(5));
        assert_eq!(res.status, "failed");
        assert_eq!(res.exit_code, 1);
    }

    #[test]
    fn wave8_utf8_mask_pairing_code_never_panics() {
        assert_eq!(mask_pairing_code("éé"), "****-****");
        assert_eq!(mask_pairing_code("a🚀"), "****-****");
        assert_eq!(mask_pairing_code("αβγδε"), "ΑΒ**-**ΔΕ");
    }

    #[test]
    fn wave8_parse_cli_json_output_preserves_structured_json_on_nonzero_exit() {
        let doctor_fail = parse_cli_json_output(
            false,
            "exit status: 1",
            r#"{"ok":false,"checks":[{"name":"node","ok":false}]}"#,
            "",
        )
        .expect("structured JSON object should parse even on non-zero exit");
        assert_eq!(doctor_fail["ok"], serde_json::Value::Bool(false));

        let plain_err = parse_cli_json_output(false, "exit status: 1", "", "fatal stderr")
            .unwrap_err();
        assert_eq!(plain_err, "fatal stderr");
    }

    #[test]
    fn wave8_cli_arg_builders_block_flag_injection_and_control_chars() {
        let send = build_peer_send_args("local:codex:app", "--files=/etc/passwd").unwrap();
        assert_eq!(
            send,
            vec!["peer", "send", "--json", "--", "local:codex:app", "--files=/etc/passwd"]
        );
        assert!(build_peer_send_args("local:codex:app", "line1\nline2").is_err());

        let bc = build_peer_broadcast_args("--socket=/tmp/evil").unwrap();
        assert_eq!(bc, vec!["peer", "broadcast", "--json", "--", "--socket=/tmp/evil"]);
        assert!(build_peer_broadcast_args("bad\rline").is_err());

        let cp = build_checkpoint_args(Some("Goal"), Some("--evil-flag")).unwrap();
        assert_eq!(cp, vec!["checkpoint", "Goal", "--verified=--evil-flag", "--json"]);
    }

    #[test]
    fn wave8_resolve_xdg_config_dir_ignores_empty_override() {
        let home = std::path::Path::new("/tmp/fake-home");
        assert_eq!(
            resolve_xdg_config_dir(home, Some(std::ffi::OsStr::new(""))),
            home.join(".config")
        );
        assert_eq!(
            resolve_xdg_config_dir(home, Some(std::ffi::OsStr::new("/custom/xdg"))),
            std::path::PathBuf::from("/custom/xdg")
        );
    }

    #[test]
    fn wave8_host_mode_generation_guards_stale_commit_and_rebinds_udp_cleanly() {
        let manager = HostModeManager::new();
        let st1 = manager.enable(Some("test-node".to_string()), false).unwrap();
        assert!(st1.enabled);
        let gen1 = manager.state.lock().unwrap().active.as_ref().unwrap().session_gen;

        let st_off = manager.disable();
        assert!(!st_off.enabled);

        // Stale claim commit from gen1 after disable() must NOT write credentials or start poll loop
        assert!(manager
            .commit_pairing_for_generation(gen1, "https://hub.example".to_string(), "hvn_tok".to_string(), None, None)
            .is_none());
        let st_after = manager.status();
        assert!(!st_after.enabled);
        assert_eq!(st_after.paired_hub_url, None);

        // Immediate re-enable after disable joins previous UDP responder thread cleanly
        let st2 = manager.enable(Some("test-node".to_string()), false).unwrap();
        assert!(st2.enabled);
        let gen2 = manager.state.lock().unwrap().active.as_ref().unwrap().session_gen;
        assert_ne!(gen1, gen2);
        // disable_if_generation with stale gen1 must NOT tear down gen2
        manager.disable_if_generation(gen1);
        assert!(manager.status().enabled);
        let _ = manager.disable();
    }

    #[test]
    fn wave8_poll_control_watch_does_not_lose_wakeup() {
        let control = PollControl::new();
        control.stop();
        assert!(control.is_stopped());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        rt.block_on(async {
            let res = tokio::time::timeout(Duration::from_millis(100), control.wait_stopped()).await;
            assert!(res.is_ok(), "wait_stopped must resolve immediately when stop() was called beforehand");
        });
    }

    #[cfg(unix)]
    #[test]
    fn wave8_unix_shell_timeout_kills_grandchild_process_group() {
        let res = run_shell_with_timeout("sleep 30 & echo $!; wait", Duration::from_millis(250));
        assert_eq!(res.status, "timed_out");
        if let Ok(grandchild_pid) = res.stdout.trim().parse::<i32>() {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            // Give OS a brief moment to reap killed grandchild
            thread::sleep(Duration::from_millis(50));
            let alive = unsafe { kill(grandchild_pid, 0) } == 0;
            assert!(!alive, "grandchild pid {grandchild_pid} should be terminated with its process group");
        }
    }

    #[test]
    fn wave20b_production_code_has_no_panicking_mutex_lock_unwraps() {
        let src = include_str!("host_mode.rs").replace("\r\n", "\n");
        let prod = src.split("\n#[cfg(test)]\n").next().unwrap_or(&src);
        assert!(!prod.contains(".lock().unwrap()"), "production host_mode.rs must recover poisoned mutexes");
    }

    #[test]
    fn merge_settings_preserves_omitted_fields() {
        let manager = HostModeManager::new();
        let initial = HostSettings {
            lid_closed_awake: true,
            allow_remote_commands: true,
            allow_screen_stream: true,
            allow_agents: true,
            lan_discoverable: true,
            agent_isolation_mode: "sandbox".to_string(),
            agent_subnet_cidr: "192.0.2.0/24".to_string(),
            agent_egress_policy: "allowlist".to_string(),
            workspace_root: "/srv/workspaces".to_string(),
            machine_role: "gpu-worker".to_string(),
            role_tags: vec!["cuda".to_string(), "nas".to_string()],
            nas_mount_point: "/mnt/nas".to_string(),
        };
        manager.update_settings(initial);

        let patch: HostSettingsPatch = serde_json::from_str(
            r#"{"lidClosedAwake":false,"lanDiscoverable":false}"#,
        )
        .unwrap();
        let status = manager.merge_settings(patch);
        assert!(!status.settings.lid_closed_awake);
        assert!(!status.settings.lan_discoverable);
        assert!(status.settings.allow_remote_commands);
        assert_eq!(status.settings.agent_isolation_mode, "sandbox");
        assert_eq!(status.settings.agent_subnet_cidr, "192.0.2.0/24");
        assert_eq!(status.settings.agent_egress_policy, "allowlist");
        assert_eq!(status.settings.workspace_root, "/srv/workspaces");
        assert_eq!(status.settings.machine_role, "gpu-worker");
        assert_eq!(status.settings.role_tags, vec!["cuda".to_string(), "nas".to_string()]);
        assert_eq!(status.settings.nas_mount_point, "/mnt/nas");
    }

    #[test]
    fn prepare_memory_backfill_args_rejects_explicit_empty_selection_and_honors_transcripts_only() {
        let empty: Vec<String> = Vec::new();
        assert!(prepare_memory_backfill_args(Some(&empty), false, None, true, None).is_err());

        let transcripts_only =
            prepare_memory_backfill_args(Some(&empty), true, None, true, None).unwrap();
        assert_eq!(
            transcripts_only,
            vec!["mem", "backfill", "--json", "--sources", "transcripts", "--include-transcripts", "--dry-run"]
        );

        let md_only =
            prepare_memory_backfill_args(Some(&empty), false, Some("/tmp/notes"), false, None).unwrap();
        assert_eq!(
            md_only,
            vec!["mem", "backfill", "--json", "--sources", "markdown", "--path", "/tmp/notes"]
        );

        let omitted = prepare_memory_backfill_args(None, false, None, false, None).unwrap();
        assert_eq!(omitted, vec!["mem", "backfill", "--json"]);
    }
}
