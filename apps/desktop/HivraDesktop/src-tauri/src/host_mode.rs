use rand::Rng;
use serde::{Deserialize, Serialize};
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostModeStatus {
    pub enabled: bool,
    pub node_id: String,
    pub name: String,
    pub platform: String,
    pub pairing_code: Option<String>,
    pub pairing_hint: Option<String>,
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
            active: Mutex::new(None),
        }
    }

    pub fn status(&self) -> HostModeStatus {
        let name = self.name.lock().unwrap().clone();
        let active = self.active.lock().unwrap();
        match active.as_ref() {
            Some(state) => HostModeStatus {
                enabled: true,
                node_id: self.node_id.clone(),
                name,
                platform: current_platform().to_string(),
                pairing_code: Some(state.pairing_code.clone()),
                pairing_hint: Some(mask_pairing_code(&state.pairing_code)),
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
}
