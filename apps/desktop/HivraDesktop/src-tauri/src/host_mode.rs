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
    let scheme = url.scheme();
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lc = host.to_ascii_lowercase();
    if scheme == "https" && TRUSTED_HTTPS_HUB_HOSTS.contains(&host_lc.as_str()) {
        return true;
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
    if !is_safe_hub_url(&parsed_hub) {
        return None;
    }
    let claim_token = claim?;
    if !claim_token.starts_with("hvc_") || claim_token.len() < 12 {
        return None;
    }

    Some(HostEnableDeepLink {
        hub_url: hub_str.trim_end_matches('/').to_string(),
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
    if !is_safe_hub_url(&parsed_hub) {
        return None;
    }
    let code = code_raw?;
    if !code.starts_with("hvx_") || code.len() < 20 || code.len() > 160 {
        return None;
    }
    Some(AgentsConnectDeepLink {
        hub_url: hub_str.trim_end_matches('/').to_string(),
        exchange_code: code,
    })
}

fn upsert_json_mcp_server(path: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut root: serde_json::Value = if path.exists() {
        let raw = std::fs::read_to_string(path).unwrap_or_default();
        serde_json::from_str(&raw).unwrap_or_else(|_| serde_json::json!({}))
    } else {
        serde_json::json!({})
    };
    if !root.is_object() {
        root = serde_json::json!({});
    }
    let obj = root.as_object_mut().unwrap();
    let servers = obj
        .entry("mcpServers".to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !servers.is_object() {
        *servers = serde_json::json!({});
    }
    let desired = serde_json::json!({
        "command": "npx",
        "args": ["-y", "@hivra/cli", "mcp"]
    });
    let map = servers.as_object_mut().unwrap();
    if map.get("hivra") == Some(&desired) && path.exists() {
        return Ok(());
    }
    map.insert("hivra".to_string(), desired);
    let formatted = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    std::fs::write(path, format!("{formatted}\n")).map_err(|e| e.to_string())
}

fn upsert_codex_toml_server(path: &std::path::Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let existing = std::fs::read_to_string(path).unwrap_or_default();
    let mut kept: Vec<&str> = Vec::new();
    let mut skipping = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            skipping = trimmed == "[mcp_servers.hivra]";
        }
        if !skipping {
            kept.push(line);
        }
    }
    while kept.last().is_some_and(|l| l.trim().is_empty()) {
        kept.pop();
    }
    let block = "[mcp_servers.hivra]\ncommand = \"npx\"\nargs = [\"-y\", \"@hivra/cli\", \"mcp\"]\n";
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
        let _ = upsert_json_mcp_server(&t3_dir.join("mcp.json"));
        connected.push("T3 Code".to_string());
    }

    // Claude Code
    let claude_json = home.join(".claude.json");
    let claude_dir = home.join(".claude");
    if claude_json.exists() || claude_dir.exists() {
        let _ = upsert_json_mcp_server(&claude_json);
        connected.push("Claude Code".to_string());
    }

    // Codex
    let codex_dir = home.join(".codex");
    if codex_dir.exists() {
        let _ = upsert_codex_toml_server(&codex_dir.join("config.toml"));
        connected.push("Codex".to_string());
    }

    // Cursor
    let cursor_dir = home.join(".cursor");
    if cursor_dir.exists() {
        let _ = upsert_json_mcp_server(&cursor_dir.join("mcp.json"));
        connected.push("Cursor".to_string());
    }

    // Windsurf
    let windsurf_dir = home.join(".codeium").join("windsurf");
    if windsurf_dir.exists() {
        let _ = upsert_json_mcp_server(&windsurf_dir.join("mcp_config.json"));
        connected.push("Windsurf".to_string());
    }

    // Antigravity
    let agy_dir = home.join(".gemini").join("antigravity");
    if agy_dir.exists() {
        let _ = upsert_json_mcp_server(&agy_dir.join("mcp_config.json"));
        connected.push("Antigravity".to_string());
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
    tokio::task::spawn_blocking(move || install_coding_agents_at(&home, &hub_url, &token))
        .await
        .map_err(|e| format!("Coding agent installer worker failed: {e}"))?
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
    let clean = code.trim().to_uppercase();
    if clean.len() < 4 {
        return "****-****".to_string();
    }
    format!("{}**-**{}", &clean[0..2], &clean[clean.len() - 2..])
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
    let (captured_at, docker_available, wsl_available) = (*cache.lock().unwrap())?;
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
    if let Some((captured_at, docker_available, wsl_available)) = *cache.lock().unwrap() {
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
    *cache.lock().unwrap() = Some((Instant::now(), docker_available, wsl_available));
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
    stop: AtomicBool,
    notify: tokio::sync::Notify,
}

impl PollControl {
    fn new() -> Self {
        Self {
            stop: AtomicBool::new(false),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn is_stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }

    fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        self.notify.notify_waiters();
    }
}

fn wake_udp_responder(port: u16) {
    if let Ok(sock) = UdpSocket::bind("127.0.0.1:0") {
        let _ = sock.send_to(b"hivra-stop", ("127.0.0.1", port));
    }
}

struct ActiveHostMode {
    pairing_code: String,
    lid_closed_awake: bool,
    power_mode: String,
    discovery_port: u16,
    stop_flag: Arc<AtomicBool>,
    inhibit_child: Option<Child>,
}

impl Drop for ActiveHostMode {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        wake_udp_responder(self.discovery_port);
        if let Some(mut child) = self.inhibit_child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub struct HostModeManager {
    node_id: String,
    name: Mutex<String>,
    settings: Arc<Mutex<HostSettings>>,
    lan_discoverable: Arc<AtomicBool>,
    paired_hub_url: Mutex<Option<String>>,
    heartbeat_token: Mutex<Option<String>>,
    active: Mutex<Option<ActiveHostMode>>,
    poll_control: Mutex<Option<Arc<PollControl>>>,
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
            paired_hub_url: Mutex::new(None),
            heartbeat_token: Mutex::new(None),
            active: Mutex::new(None),
            poll_control: Mutex::new(None),
        }
    }

    pub fn shutdown(&self) {
        let _ = self.disable();
    }

    pub fn update_settings(&self, next: HostSettings) -> HostModeStatus {
        self.lan_discoverable.store(next.lan_discoverable, Ordering::Release);
        *self.settings.lock().unwrap() = next;
        self.status()
    }

    pub fn status(&self) -> HostModeStatus {
        let name = self.name.lock().unwrap().clone();
        let settings = self.settings.lock().unwrap().clone();
        let paired_hub_url = self.paired_hub_url.lock().unwrap().clone();
        let active = self.active.lock().unwrap();
        match active.as_ref() {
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
                *self.name.lock().unwrap() = trimmed.to_string();
            }
        }
        if self.active.lock().unwrap().is_some() {
            return Ok(self.status());
        }

        let mut guard = self.active.lock().unwrap();
        if guard.is_some() {
            drop(guard);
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
        let name = self.name.lock().unwrap().clone();
        let pairing_hint = mask_pairing_code(&pairing_code);
        let platform = current_platform().to_string();
        let arch = std::env::consts::ARCH.to_string();

        let socket = UdpSocket::bind(format!("0.0.0.0:{DEFAULT_DISCOVERY_PORT}"))
            .or_else(|_| UdpSocket::bind("0.0.0.0:0"))
            .map_err(|e| format!("Could not bind LAN discovery socket: {e}"))?;
        let _ = socket.join_multicast_v4(&Ipv4Addr::new(224, 0, 0, 251), &Ipv4Addr::UNSPECIFIED);
        let discovery_port = socket.local_addr().map(|a| a.port()).unwrap_or(DEFAULT_DISCOVERY_PORT);

        thread::spawn(move || {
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
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });

        *guard = Some(ActiveHostMode {
            pairing_code,
            lid_closed_awake: lid_closed,
            power_mode,
            discovery_port,
            stop_flag,
            inhibit_child,
        });
        drop(guard);
        Ok(self.status())
    }

    pub fn disable(&self) -> HostModeStatus {
        if let Some(control) = self.poll_control.lock().unwrap().take() {
            control.stop();
        }
        shutdown_windows_screen_worker();
        let had_active = {
            let mut guard = self.active.lock().unwrap();
            guard.take().is_some()
        };
        #[cfg(target_os = "windows")]
        if had_active {
            run_windows_powercfg_batch(windows_restore_power_commands());
        }
        #[cfg(not(target_os = "windows"))]
        let _ = had_active;
        self.status()
    }

    pub async fn enable_from_deep_link(
        self: &Arc<Self>,
        req: HostEnableDeepLink,
        http: reqwest::Client,
    ) -> Result<HostModeStatus, String> {
        self.lan_discoverable.store(req.settings.lan_discoverable, Ordering::Release);
        *self.settings.lock().unwrap() = req.settings.clone();
        let manager_for_enable = Arc::clone(self);
        let enable_name = req.name.clone();
        let lid_closed = req.settings.lid_closed_awake;
        let _ = tokio::task::spawn_blocking(move || manager_for_enable.enable(enable_name, lid_closed))
            .await
            .map_err(|e| format!("Host Mode enable worker failed: {e}"))??;

        let node_id = self.node_id.clone();
        let name = self.name.lock().unwrap().clone();
        let capabilities = match try_collect_capabilities_fast(lid_closed) {
            Some(c) => c,
            None => tokio::task::spawn_blocking(move || collect_capabilities_cached(lid_closed))
                .await
                .map_err(|e| format!("Capability probe failed: {e}"))?,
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

        let response = http
            .post(&claim_url)
            .header("authorization", format!("Bearer {}", req.claim_token))
            .json(&payload)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| format!("Could not reach Hivra hub: {e}"))?;

        if !response.status().is_success() {
            return Err(format!("Hivra claim failed (HTTP {})", response.status().as_u16()));
        }

        let body: ClaimTokenEnvelope = response
            .json()
            .await
            .map_err(|e| format!("Invalid claim response: {e}"))?;
        let heartbeat_token = body
            .into_heartbeat_token()
            .ok_or_else(|| "Hub did not return a host heartbeat token".to_string())?;

        *self.paired_hub_url.lock().unwrap() = Some(req.hub_url.clone());
        *self.heartbeat_token.lock().unwrap() = Some(heartbeat_token.clone());

        let is_active = self.active.lock().unwrap().is_some();
        if is_active {
            let next_control = Arc::new(PollControl::new());
            if let Some(prev) = self.poll_control.lock().unwrap().replace(Arc::clone(&next_control)) {
                prev.stop();
            }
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
        }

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
        let lid_closed = shared_settings.lock().unwrap().lid_closed_awake;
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
                            let local = shared_settings.lock().unwrap().clone();
                            let s_clone = match remote_settings {
                                Some(parsed) => clamp_remote_settings(&local, parsed),
                                None => local,
                            };
                            executed_command = true;
                            last_command_at = Instant::now();
                            let cmd_id = cmd_obj.id;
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

        if poll_ok {
            consecutive_errors = 0;
        } else {
            consecutive_errors = consecutive_errors.saturating_add(1);
        }

        if control.is_stopped() {
            break;
        }
        let delay = next_poll_delay_with_idle(consecutive_errors, executed_command, last_command_at.elapsed());
        let _ = tokio::time::timeout(delay, control.notify.notified()).await;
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

pub(crate) fn run_shell_with_timeout(command: &str, timeout: Duration) -> CommandResult {
    let spawn_result = if cfg!(target_os = "windows") {
        silent_command("cmd")
            .args(["/C", command])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
    } else {
        silent_command("sh")
            .args(["-lc", command])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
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
            *lock.lock().unwrap() += 1;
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
            *lock.lock().unwrap() += 1;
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
                    let _ = child.kill();
                    break child.wait().ok();
                }
                let sleep_for = wait_step.min(deadline - now);
                let (lock, cvar) = &*eof_signal;
                let guard = lock.lock().unwrap();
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

    let out_bytes = if timed_out {
        out_rx.recv_timeout(Duration::from_millis(200)).unwrap_or_default()
    } else {
        out_rx.recv().unwrap_or_default()
    };
    let err_bytes = if timed_out {
        err_rx.recv_timeout(Duration::from_millis(200)).unwrap_or_default()
    } else {
        err_rx.recv().unwrap_or_default()
    };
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
        _ => CommandResult {
            status: "completed",
            exit_code: 0,
            stdout: "ok".to_string(),
            stderr: String::new(),
            result_json: None,
        },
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

        const PS_WORKER_SCRIPT: &str = r#"Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object {$_.MimeType -eq 'image/jpeg'}; $ep=New-Object System.Drawing.Imaging.EncoderParameters 1; $ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, 75L); $ms=New-Object System.IO.MemoryStream; while (($line = [Console]::In.ReadLine()) -ne $null) { if ($line -eq 'QUIT') { break } try { $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $raw=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($raw); $g.CopyFromScreen($b.Left,$b.Top,0,0,$raw.Size); $g.Dispose(); $out=$raw; if($b.Width -gt 1920){ $nw=1920; $nh=[int][Math]::Round($b.Height * (1920.0 / $b.Width)); $scaled=New-Object System.Drawing.Bitmap $nw,$nh; $sg=[System.Drawing.Graphics]::FromImage($scaled); $sg.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::Bilinear; $sg.DrawImage($raw,0,0,$nw,$nh); $sg.Dispose(); $raw.Dispose(); $out=$scaled; } $ms.SetLength(0); $out.Save($ms,$enc,$ep); $out.Dispose(); $arr=$ms.ToArray(); [Console]::Out.WriteLine("$($arr.Length):$([Convert]::ToBase64String($arr))"); [Console]::Out.Flush() } catch { [Console]::Out.WriteLine("ERR:$($_.Exception.Message)"); [Console]::Out.Flush() } } $ms.Dispose();"#;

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
        *lock.lock().unwrap() = None;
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
fn try_capture_with_linux_tool(tool: LinuxCaptureTool) -> Option<Vec<u8>> {
    match tool {
        LinuxCaptureTool::Grim => {
            let bin = find_executable_in_path("grim")?;
            let out = silent_command(bin)
                .args(["-t", "jpeg", "-q", "75", "-"])
                .stderr(Stdio::null())
                .output()
                .ok()?;
            (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
        }
        LinuxCaptureTool::Maim => {
            let bin = find_executable_in_path("maim")?;
            let out = silent_command(bin)
                .args(["-f", "jpg", "-m", "7"])
                .stderr(Stdio::null())
                .output()
                .ok()?;
            (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
        }
        LinuxCaptureTool::Import => {
            let bin = find_executable_in_path("import")?;
            let out = silent_command(bin)
                .args(["-window", "root", "-quality", "75", "jpeg:-"])
                .stderr(Stdio::null())
                .output()
                .ok()?;
            (out.status.success() && !out.stdout.is_empty()).then_some(out.stdout)
        }
        LinuxCaptureTool::Scrot => {
            let bin = find_executable_in_path("scrot")?;
            let tmp = std::env::temp_dir().join(format!("hivra-screen-{}.jpg", rand::thread_rng().gen::<u64>()));
            let ok = silent_command(bin)
                .args(["-q", "75", &tmp.to_string_lossy()])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            let bytes = if ok { std::fs::read(&tmp).ok() } else { None };
            let _ = std::fs::remove_file(&tmp);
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
        let mut slot = lock.lock().unwrap();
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
        let cached = *cache.lock().unwrap();
        if let Some(tool) = cached {
            if let Some(data) = try_capture_with_linux_tool(tool) {
                return screenshot_completed(&data);
            }
            *cache.lock().unwrap() = None;
        }
        let is_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
        for &tool in linux_capture_tool_order(is_wayland) {
            if Some(tool) == cached {
                continue;
            }
            if let Some(data) = try_capture_with_linux_tool(tool) {
                *cache.lock().unwrap() = Some(tool);
                return screenshot_completed(&data);
            }
        }
        CommandResult::failed("Could not capture desktop screen on this host.")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(t3_json["mcpServers"]["hivra"]["command"], "npx");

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
        assert_eq!(t3_json_after["mcpServers"]["hivra"]["command"], "npx");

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
}
