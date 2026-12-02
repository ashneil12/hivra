use rand::Rng;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use url::Url;
use std::collections::HashMap;
use std::net::{SocketAddr, UdpSocket};
use std::process::{Child, Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};

pub const HIVRA_LAN_PROTOCOL: &str = "hivra-lan-v1";
pub const HIVRA_MULTICAST_ADDR: &str = "224.0.0.251";
pub const DEFAULT_DISCOVERY_PORT: u16 = 41234;
pub const DEFAULT_DAEMON_PORT: u16 = 41235;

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostSettings {
    pub lid_closed_awake: bool,
    pub allow_remote_commands: bool,
    pub allow_screen_stream: bool,
    pub allow_agents: bool,
    pub lan_discoverable: bool,
}

impl Default for HostSettings {
    fn default() -> Self {
        Self {
            lid_closed_awake: true,
            allow_remote_commands: true,
            allow_screen_stream: true,
            allow_agents: true,
            lan_discoverable: true,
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

pub fn is_safe_hub_url(url: &Url) -> bool {
    let scheme = url.scheme();
    let Some(host) = url.host_str() else {
        return false;
    };
    if scheme == "https" {
        return !host.is_empty();
    }
    if scheme == "http" {
        if host == "localhost" || host == "127.0.0.1" {
            return true;
        }
        let parts: Vec<Option<u8>> = host.split('.').map(|p| p.parse::<u8>().ok()).collect();
        if parts.len() == 4 && parts.iter().all(|p| p.is_some()) {
            let (a, b) = (parts[0].unwrap(), parts[1].unwrap());
            return a == 10 || (a == 192 && b == 168) || (a == 172 && (16..=31).contains(&b));
        }
    }
    false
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

pub fn generate_pairing_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut rng = rand::thread_rng();
    let chars: String = (0..8)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    format!("{}-{}", &chars[0..4], &chars[4..8])
}

pub fn generate_node_id() -> String {
    let mut rng = rand::thread_rng();
    let mut bytes = [0u8; 8];
    rng.fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("node-{hex}")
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

pub fn format_discover_probe(nonce: &str) -> String {
    serde_json::to_string(&DiscoverProbe {
        protocol: HIVRA_LAN_PROTOCOL.to_string(),
        kind: "discover".to_string(),
        nonce: nonce.to_string(),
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
    let _ = socket.set_read_timeout(Some(Duration::from_millis(120)));

    let mut rng = rand::thread_rng();
    let nonce: String = (0..8).map(|_| format!("{:02x}", rng.gen::<u8>())).collect();
    let probe = format_discover_probe(&nonce);

    for target in targets {
        let dest = format!("{target}:{port}");
        let _ = socket.send_to(probe.as_bytes(), &dest);
    }

    let deadline = Instant::now() + Duration::from_millis(timeout_ms.clamp(150, 5_000));
    let mut found: HashMap<String, DiscoveredLanHost> = HashMap::new();
    let mut buf = [0u8; 4096];

    while Instant::now() < deadline {
        match socket.recv_from(&mut buf) {
            Ok((len, sender)) => {
                if let Some(host) = parse_lan_beacon(&buf[..len], &nonce, sender) {
                    found.insert(host.node_id.clone(), host);
                }
            }
            Err(_) => continue,
        }
    }

    let mut list: Vec<DiscoveredLanHost> = found.into_values().collect();
    list.sort_by(|a, b| a.name.cmp(&b.name));
    list
}

fn collect_capabilities(lid_closed_awake: bool) -> HostCapabilities {
    let cpu_cores = thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    let docker_available = Command::new("docker")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let wsl_available = if cfg!(target_os = "windows") {
        Command::new("wsl")
            .arg("--status")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    } else {
        false
    };
    HostCapabilities {
        cpu_cores,
        memory_gb: 8,
        docker_available,
        wsl_available,
        lid_closed_awake,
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

pub struct HostModeManager {
    node_id: String,
    name: Mutex<String>,
    settings: Mutex<HostSettings>,
    paired_hub_url: Mutex<Option<String>>,
    heartbeat_token: Mutex<Option<String>>,
    active: Mutex<Option<ActiveHostMode>>,
}

impl HostModeManager {
    pub fn new() -> Self {
        let host_name = std::env::var("COMPUTERNAME")
            .or_else(|_| std::env::var("HOSTNAME"))
            .unwrap_or_else(|_| "hivra-desktop-host".to_string());
        Self {
            node_id: generate_node_id(),
            name: Mutex::new(host_name),
            settings: Mutex::new(HostSettings::default()),
            paired_hub_url: Mutex::new(None),
            heartbeat_token: Mutex::new(None),
            active: Mutex::new(None),
        }
    }

    pub fn update_settings(&self, next: HostSettings) -> HostModeStatus {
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
        let mut guard = self.active.lock().unwrap();
        if guard.is_some() {
            drop(guard);
            return Ok(self.status());
        }

        let pairing_code = generate_pairing_code();
        let mut inhibit_child = None;
        let power_mode;

        if cfg!(target_os = "windows") {
            for cmd in windows_lid_closed_commands(lid_closed) {
                let _ = Command::new(cmd[0])
                    .args(&cmd[1..])
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
            power_mode = if lid_closed {
                "windows-lid-closed-ac".to_string()
            } else {
                "windows-keep-awake-ac".to_string()
            };
        } else if cfg!(target_os = "linux") {
            let cmd = linux_inhibit_command(lid_closed);
            inhibit_child = Command::new(cmd[0])
                .args(&cmd[1..])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .ok();
            power_mode = "linux-systemd-inhibit-lid".to_string();
        } else {
            inhibit_child = Command::new("caffeinate")
                .args(["-s", "-i"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .ok();
            power_mode = "macos-caffeinate-ac".to_string();
        }

        let stop_flag = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop_flag);
        let node_id = self.node_id.clone();
        let name = self.name.lock().unwrap().clone();
        let pairing_hint = mask_pairing_code(&pairing_code);
        let capabilities = collect_capabilities(lid_closed);

        let socket = UdpSocket::bind(format!("0.0.0.0:{DEFAULT_DISCOVERY_PORT}"))
            .or_else(|_| UdpSocket::bind("0.0.0.0:0"))
            .map_err(|e| format!("Could not bind LAN discovery socket: {e}"))?;
        let discovery_port = socket.local_addr().map(|a| a.port()).unwrap_or(DEFAULT_DISCOVERY_PORT);
        let _ = socket.set_read_timeout(Some(Duration::from_millis(250)));

        thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while !thread_stop.load(Ordering::Relaxed) {
                if let Ok((len, sender)) = socket.recv_from(&mut buf) {
                    if let Ok(probe) = serde_json::from_slice::<DiscoverProbe>(&buf[..len]) {
                        if probe.protocol == HIVRA_LAN_PROTOCOL && probe.kind == "discover" {
                            let beacon = HostBeacon {
                                protocol: HIVRA_LAN_PROTOCOL.to_string(),
                                kind: "host-beacon".to_string(),
                                nonce: probe.nonce,
                                node_id: node_id.clone(),
                                name: name.clone(),
                                hostname: name.clone(),
                                platform: current_platform().to_string(),
                                arch: std::env::consts::ARCH.to_string(),
                                daemon_port: DEFAULT_DAEMON_PORT,
                                ssh_port: 22,
                                lan_addresses: vec![],
                                pairing_hint: pairing_hint.clone(),
                                capabilities: capabilities.clone(),
                            };
                            if let Ok(payload) = serde_json::to_vec(&beacon) {
                                let _ = socket.send_to(&payload, sender);
                            }
                        }
                    }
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
        let mut guard = self.active.lock().unwrap();
        if let Some(mut state) = guard.take() {
            state.stop_flag.store(true, Ordering::Relaxed);
            if let Some(mut child) = state.inhibit_child.take() {
                let _ = child.kill();
            }
            if cfg!(target_os = "windows") {
                for cmd in windows_restore_power_commands() {
                    let _ = Command::new(cmd[0])
                        .args(&cmd[1..])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .status();
                }
            }
        }
        drop(guard);
        self.status()
    }

    pub async fn enable_from_deep_link(
        &self,
        req: HostEnableDeepLink,
        http: reqwest::Client,
    ) -> Result<HostModeStatus, String> {
        *self.settings.lock().unwrap() = req.settings.clone();
        let _ = self.enable(req.name.clone(), req.settings.lid_closed_awake)?;

        let node_id = self.node_id.clone();
        let name = self.name.lock().unwrap().clone();
        let capabilities = collect_capabilities(req.settings.lid_closed_awake);

        let claim_url = format!("{}/api/infrastructure/lan-hosts/claim", req.hub_url);
        let payload = serde_json::json!({
            "nodeId": node_id,
            "name": name,
            "hostname": name,
            "platform": current_platform(),
            "arch": std::env::consts::ARCH,
            "lanAddresses": [],
            "daemonPort": DEFAULT_DAEMON_PORT,
            "sshPort": 22,
            "capabilities": capabilities,
        });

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

        let body: serde_json::Value = response
            .json()
            .await
            .map_err(|e| format!("Invalid claim response: {e}"))?;
        let data = body.get("data").unwrap_or(&body);
        let heartbeat_token = data
            .get("heartbeatToken")
            .and_then(|v| v.as_str())
            .filter(|s| s.starts_with("hvn_"))
            .ok_or_else(|| "Hub did not return a host heartbeat token".to_string())?
            .to_string();

        *self.paired_hub_url.lock().unwrap() = Some(req.hub_url.clone());
        *self.heartbeat_token.lock().unwrap() = Some(heartbeat_token.clone());

        let stop_flag = {
            let guard = self.active.lock().unwrap();
            guard.as_ref().map(|a| a.stop_flag.clone())
        };

        if let Some(stop_flag) = stop_flag {
            let hub_url = req.hub_url;
            let poll_node_id = self.node_id.clone();
            let poll_settings = req.settings;
            tauri::async_runtime::spawn(async move {
                run_remote_control_poll_loop(
                    http,
                    hub_url,
                    heartbeat_token,
                    poll_node_id,
                    poll_settings,
                    stop_flag,
                )
                .await;
            });
        }

        Ok(self.status())
    }
}

async fn run_remote_control_poll_loop(
    http: reqwest::Client,
    hub_url: String,
    token: String,
    node_id: String,
    mut settings: HostSettings,
    stop_flag: Arc<AtomicBool>,
) {
    let poll_url = format!("{hub_url}/api/infrastructure/lan-hosts/poll");
    while !stop_flag.load(Ordering::Relaxed) {
        let caps = collect_capabilities(settings.lid_closed_awake);
        let res = http
            .post(&poll_url)
            .header("authorization", format!("Bearer {token}"))
            .json(&serde_json::json!({
                "nodeId": node_id,
                "daemonPort": DEFAULT_DAEMON_PORT,
                "capabilities": caps,
            }))
            .timeout(Duration::from_secs(15))
            .send()
            .await;

        if let Ok(resp) = res {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    let data = json.get("data").unwrap_or(&json);
                    if let Some(s) = data.get("settings") {
                        if let Ok(parsed) = serde_json::from_value::<HostSettings>(s.clone()) {
                            settings = parsed;
                        }
                    }
                    if let Some(cmd_obj) = data.get("command").filter(|v| v.is_object()) {
                        let cmd_id = cmd_obj.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let kind = cmd_obj.get("kind").and_then(|v| v.as_str()).unwrap_or("shell").to_string();
                        let command = cmd_obj.get("command").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        if !cmd_id.is_empty() {
                            let s_clone = settings.clone();
                            let result_payload = tokio::task::spawn_blocking(move || {
                                execute_remote_command(&kind, &command, &s_clone)
                            })
                            .await
                            .unwrap_or_else(|_| serde_json::json!({
                                "status": "failed",
                                "exitCode": 1,
                                "stdout": "",
                                "stderr": "Command worker panicked"
                            }));

                            let result_url = format!("{hub_url}/api/infrastructure/lan-hosts/commands/{cmd_id}/result");
                            let _ = http
                                .post(&result_url)
                                .header("authorization", format!("Bearer {token}"))
                                .json(&result_payload)
                                .timeout(Duration::from_secs(20))
                                .send()
                                .await;
                        }
                    }
                }
            }
        }

        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

fn execute_remote_command(kind: &str, command: &str, settings: &HostSettings) -> serde_json::Value {
    match kind {
        "shell" => {
            if !settings.allow_remote_commands {
                return serde_json::json!({
                    "status": "failed",
                    "exitCode": 1,
                    "stdout": "",
                    "stderr": "Remote commands are disabled in this host's Customize settings."
                });
            }
            let output = if cfg!(target_os = "windows") {
                Command::new("cmd").args(["/C", command]).output()
            } else {
                Command::new("sh").args(["-lc", command]).output()
            };
            match output {
                Ok(out) => {
                    let stdout = String::from_utf8_lossy(&out.stdout).chars().take(65536).collect::<String>();
                    let stderr = String::from_utf8_lossy(&out.stderr).chars().take(65536).collect::<String>();
                    let code = out.status.code().unwrap_or(1);
                    serde_json::json!({
                        "status": if code == 0 { "completed" } else { "failed" },
                        "exitCode": code,
                        "stdout": stdout,
                        "stderr": stderr,
                    })
                }
                Err(err) => serde_json::json!({
                    "status": "failed",
                    "exitCode": 1,
                    "stdout": "",
                    "stderr": err.to_string(),
                }),
            }
        }
        "screenshot" => {
            if !settings.allow_screen_stream {
                return serde_json::json!({
                    "status": "failed",
                    "exitCode": 1,
                    "stdout": "",
                    "stderr": "Desktop screen view is disabled in this host's Customize settings."
                });
            }
            capture_screen_jpeg_payload()
        }
        _ => serde_json::json!({
            "status": "completed",
            "exitCode": 0,
            "stdout": "ok",
            "stderr": "",
        }),
    }
}

fn capture_screen_jpeg_payload() -> serde_json::Value {
    let tmp = std::env::temp_dir().join(format!("hivra-screen-{}.jpg", rand::thread_rng().gen::<u64>()));
    let captured = if cfg!(target_os = "windows") {
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;              $b=[System.Windows.Forms.SystemInformation]::VirtualScreen;              $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height;              $g=[System.Drawing.Graphics]::FromImage($bmp);              $g.CopyFromScreen($b.Left,$b.Top,0,0,$bmp.Size);              $bmp.Save('{}',[System.Drawing.Imaging.ImageFormat]::Jpeg);              $g.Dispose(); $bmp.Dispose();",
            tmp.display()
        );
        Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    } else if cfg!(target_os = "macos") {
        Command::new("/usr/sbin/screencapture")
            .args(["-x", "-t", "jpg", &tmp.to_string_lossy()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    } else {
        Command::new("scrot")
            .arg(&tmp)
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
            || Command::new("grim")
                .args(["-t", "jpeg", &tmp.to_string_lossy()])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
    };

    if !captured {
        let _ = std::fs::remove_file(&tmp);
        return serde_json::json!({
            "status": "failed",
            "exitCode": 1,
            "stdout": "",
            "stderr": "Could not capture desktop screen on this host."
        });
    }

    let bytes = std::fs::read(&tmp);
    let _ = std::fs::remove_file(&tmp);
    match bytes {
        Ok(data) => {
            let b64 = BASE64.encode(&data);
            serde_json::json!({
                "status": "completed",
                "exitCode": 0,
                "stdout": "",
                "stderr": "",
                "resultJson": {
                    "imageDataUrl": format!("data:image/jpeg;base64,{b64}"),
                    "bytes": data.len(),
                }
            })
        }
        Err(err) => serde_json::json!({
            "status": "failed",
            "exitCode": 1,
            "stdout": "",
            "stderr": err.to_string(),
        }),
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

        let discovered = discover_lan_hosts_on(600, port, &["127.0.0.1"]);
        let _ = handle.join();

        assert_eq!(discovered.len(), 1);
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
}
