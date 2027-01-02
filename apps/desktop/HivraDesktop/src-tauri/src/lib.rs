//! Hivra for Windows and Linux: a small native shell around the Hivra website.
//!
//! Hivra's screens (Home, Launch, agents, computers, plans and billing) are
//! the website's own pages, so everything ships once and shows up here too.
//! The app adds what a browser tab can't: a window of its own with the
//! system's glass backdrop, sign-in through the person's browser (Google and
//! other providers refuse to run inside an app), hivra:// links and updates.
//!
//! The app's own pages (`ui/`) are the only ones that can call into the app.
//! Hivra's web pages get no access to it (see capabilities/default.json).

mod bundled_cli;
mod host_mode;
mod sign_in;

use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::watch;

/// The website the app opens. A build can point at Canary with
/// HIVRA_DESKTOP_CONNECTION=https://canary.hermesos.cloud/dashboard.
const DEFAULT_CONNECTION: &str = "https://hivra.cloud/dashboard";

/// The website reads `HivraDesktop/<version>` as "inside the desktop app"
/// (dashboard/src/lib/desktop-shell.ts). Keep the rest of the user agent close
/// to the platform's real webview rather than masquerading as another shell.
#[cfg(windows)]
const USER_AGENT: &str = concat!(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ",
    "Chrome/142 Safari/537.36 Edg/142 HivraDesktop/",
    env!("CARGO_PKG_VERSION")
);
#[cfg(target_os = "linux")]
const USER_AGENT: &str = concat!(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) ",
    "Version/17.0 Safari/605.1.15 HivraDesktop/",
    env!("CARGO_PKG_VERSION")
);
#[cfg(target_os = "macos")]
const USER_AGENT: &str = concat!(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ",
    "Version/17.0 Safari/605.1.15 HivraDesktop/",
    env!("CARGO_PKG_VERSION")
);
#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
const USER_AGENT: &str = concat!("HivraDesktop/", env!("CARGO_PKG_VERSION"));

fn platform() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        std::env::consts::OS
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProbeState {
    Pending,
    Ready(bool),
    Unreachable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SignInRouteAction {
    Allow,
    RedirectWelcome,
    WaitForProbe,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PublicRouteAction {
    Allow,
    RedirectDashboard,
    RedirectWelcome,
    WaitForProbe,
    RedirectSignIn,
    ShowOfflineFallback,
}

const PUBLIC_BOUNCE_COOLDOWN_SECS: u64 = 10;
const EXTERNAL_OPEN_SAME_URL_COOLDOWN_MS: u64 = 1_500;
const EXTERNAL_OPEN_BURST_COOLDOWN_MS: u64 = 250;
const EXTERNAL_OPEN_WINDOW_MS: u64 = 10_000;
const EXTERNAL_OPEN_MAX_PER_WINDOW: usize = 3;
const PENDING_LOCAL_NAV_TTL_MS: u64 = 5_000;
const MAX_PUBLIC_ROUTE_BOUNCES: u8 = 2;

fn should_reset_public_route_bounces(last_bounce_secs: u64, now_secs: u64) -> bool {
    last_bounce_secs == 0 || now_secs.saturating_sub(last_bounce_secs) >= PUBLIC_BOUNCE_COOLDOWN_SECS
}

/// Evaluates the dwell cooldown before reading `public_route_bounces` so an expired
/// bounce streak never lingers across long SPA sessions without a full `on_page_load`.
fn effective_public_route_bounces(
    bounces: &AtomicU8,
    last_bounce_secs: &AtomicU64,
    now_secs: u64,
) -> u8 {
    let last_bounce = last_bounce_secs.load(Ordering::Acquire);
    if should_reset_public_route_bounces(last_bounce, now_secs) {
        bounces.store(0, Ordering::Release);
        0
    } else {
        bounces.load(Ordering::Acquire)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ExternalOpenLimiter {
    last: Option<(String, u64)>,
    recent_ms: Vec<u64>,
}

fn try_claim_external_open_for_url(
    limiter: &Mutex<ExternalOpenLimiter>,
    url: &str,
    now_ms: u64,
) -> bool {
    let stamp = now_ms.max(1);
    let mut guard = limiter.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((prev_url, prev_ms)) = guard.last.as_ref() {
        let elapsed = stamp.saturating_sub(*prev_ms);
        let min_gap = if prev_url == url {
            EXTERNAL_OPEN_SAME_URL_COOLDOWN_MS
        } else {
            EXTERNAL_OPEN_BURST_COOLDOWN_MS
        };
        if elapsed < min_gap {
            return false;
        }
    }
    guard
        .recent_ms
        .retain(|ts| stamp.saturating_sub(*ts) < EXTERNAL_OPEN_WINDOW_MS);
    if guard.recent_ms.len() >= EXTERNAL_OPEN_MAX_PER_WINDOW {
        return false;
    }
    guard.last = Some((url.to_string(), stamp));
    guard.recent_ms.push(stamp);
    true
}

/// One-shot allow token for Rust-initiated navigations to local Tauri pages
/// (`tauri://localhost/*` or `http(s)://tauri.localhost/*`).
/// Runtime navigations enforce a monotonic 5s TTL; cold-start `WebviewUrl::App("index.html")`
/// uses `arm_startup` (no TTL so slow Windows WebView2 cold launches never deadlock blank,
/// while still consuming one-shot and disarming immediately on any remote navigation).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct PendingLocalNav {
    target_url: Option<String>,
    armed_at_ms: u64,
    expires: bool,
}

impl PendingLocalNav {
    fn arm(&mut self, url: &Url, now_ms: u64) {
        if is_local_app_url(url) {
            self.target_url = Some(url.as_str().to_string());
            self.armed_at_ms = now_ms.max(1);
            self.expires = true;
        } else {
            self.disarm();
        }
    }

    fn arm_startup(&mut self, url: &Url) {
        if is_local_app_url(url) {
            self.target_url = Some(url.as_str().to_string());
            self.armed_at_ms = 0;
            self.expires = false;
        } else {
            self.disarm();
        }
    }

    fn disarm(&mut self) {
        self.target_url = None;
        self.armed_at_ms = 0;
        self.expires = false;
    }

    fn disarm_if_matching(&mut self, url: &Url) {
        if self.target_url.as_deref() == Some(url.as_str()) {
            self.disarm();
        }
    }

    fn is_expired(&self, now_ms: u64) -> bool {
        self.expires && now_ms.max(1).saturating_sub(self.armed_at_ms) > PENDING_LOCAL_NAV_TTL_MS
    }

    /// Consumes the token one-shot when `url` matches the armed local target within TTL.
    fn try_consume(&mut self, url: &Url, now_ms: u64) -> Option<String> {
        let target = self.target_url.as_deref()?;
        if self.is_expired(now_ms) {
            self.disarm();
            return None;
        }
        if target == url.as_str() {
            let consumed = self.target_url.take();
            self.armed_at_ms = 0;
            self.expires = false;
            consumed
        } else {
            None
        }
    }

    /// Called on `PageLoadEvent::Finished`.
    /// Never wipes a freshly armed local navigation when an unrelated outgoing remote page
    /// finishes (preventing the `navigate(local)` -> `on_page_load(remote)` -> `on_navigation(local)`
    /// race). Only disarms when the armed local target itself finishes loading (covering WebView
    /// backends that skip `on_navigation` on initial `WebviewUrl::App`) or after TTL expiry.
    fn on_page_load_finished(&mut self, url: &Url, now_ms: u64) {
        let Some(target) = self.target_url.as_deref() else {
            return;
        };
        if self.is_expired(now_ms) || (is_local_app_url(url) && target == url.as_str()) {
            self.disarm();
        }
    }
}

fn is_local_app_url(url: &Url) -> bool {
    if sign_in::has_credentials(url) {
        return false;
    }
    let Some(host) = url.host_str().map(|h| h.trim_end_matches('.')) else {
        return false;
    };
    if url.scheme() == "tauri" && host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if (url.scheme() == "http" || url.scheme() == "https")
        && host.eq_ignore_ascii_case("tauri.localhost")
    {
        return true;
    }
    false
}

/// Fail-closed scheme & local-origin gate for `on_navigation`.
/// Remote web pages can never navigate into privileged local Tauri IPC pages
/// (`tauri://localhost/*` or `http(s)://tauri.localhost/*`) or invoke OS schemes
/// (`file:`, `data:`, `javascript:`, etc.). Local Tauri pages are reachable only
/// when initiated by Rust (`navigate`) or when navigating within local pages.
fn is_navigation_scheme_and_origin_allowed(
    url: &Url,
    current_url: Option<&Url>,
    pending_local_nav: Option<&str>,
) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if is_local_app_url(url) {
        return pending_local_nav == Some(url.as_str())
            || current_url.is_some_and(is_local_app_url);
    }
    if url.scheme() == "http" || url.scheme() == "https" {
        return !sign_in::has_credentials(url);
    }
    false
}

fn is_strict_same_origin(left: &Url, right: &Url) -> bool {
    if sign_in::has_credentials(left) || sign_in::has_credentials(right) {
        return false;
    }
    if left.scheme() != right.scheme() {
        return false;
    }
    let (Some(lh), Some(rh)) = (left.host_str(), right.host_str()) else {
        return false;
    };
    !lh.is_empty()
        && lh.eq_ignore_ascii_case(rh)
        && left.port_or_known_default() == right.port_or_known_default()
}

fn should_apply_pending_probe_navigation(
    current_url: Option<&Url>,
    connection: &Url,
    embedded: bool,
) -> bool {
    if embedded {
        return false;
    }
    let Some(url) = current_url else {
        return true;
    };
    if is_local_app_url(url)
        && (url.path().ends_with("host-mode.html") || url.path().ends_with("welcome.html"))
    {
        return false;
    }
    if sign_in::is_post_auth_workspace_route(url, connection) {
        return false;
    }
    true
}

fn decide_sign_in_interception(probe: ProbeState, embedded: bool) -> SignInRouteAction {
    if embedded {
        return SignInRouteAction::Allow;
    }
    match probe {
        ProbeState::Ready(true) => SignInRouteAction::RedirectWelcome,
        ProbeState::Pending => SignInRouteAction::WaitForProbe,
        ProbeState::Ready(false) | ProbeState::Unreachable => SignInRouteAction::Allow,
    }
}

/// Decides how `on_navigation` / `on_page_load` handles a same-origin public route.
/// Never opens the external browser from navigation/redirect callbacks (user clicks on
/// public links go through `desktop_init_script` -> `on_new_window`), so cold-start
/// redirects and programmatic `location` changes can never spawn unwanted browser tabs.
/// Caps automatic bounces (`RedirectDashboard` / `RedirectSignIn`) at `MAX_PUBLIC_ROUTE_BOUNCES`
/// to prevent infinite `/` <-> `/sign-in` or `/` <-> `/dashboard` loops.
fn decide_public_route_action(
    url: &Url,
    connection: &Url,
    has_loaded_dashboard: bool,
    bounce_count: u8,
    probe: ProbeState,
    embedded: bool,
) -> PublicRouteAction {
    if !sign_in::is_same_origin_public_route(url, connection) {
        return PublicRouteAction::Allow;
    }
    if bounce_count >= MAX_PUBLIC_ROUTE_BOUNCES {
        return PublicRouteAction::ShowOfflineFallback;
    }
    if has_loaded_dashboard && bounce_count == 0 {
        return PublicRouteAction::RedirectDashboard;
    }
    match decide_sign_in_interception(probe, embedded) {
        SignInRouteAction::RedirectWelcome => PublicRouteAction::RedirectWelcome,
        SignInRouteAction::WaitForProbe => PublicRouteAction::WaitForProbe,
        SignInRouteAction::Allow => PublicRouteAction::RedirectSignIn,
    }
}

const DEFAULT_WINDOW_WIDTH: f64 = 1280.0;
const DEFAULT_WINDOW_HEIGHT: f64 = 820.0;
const MIN_WINDOW_WIDTH: f64 = 900.0;
const MIN_WINDOW_HEIGHT: f64 = 600.0;
const MAX_WINDOW_DIMENSION: f64 = 16384.0;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct WindowBounds {
    width: f64,
    height: f64,
    #[serde(default)]
    maximized: bool,
}

impl Default for WindowBounds {
    fn default() -> Self {
        Self {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            maximized: false,
        }
    }
}

fn sanitize_window_bounds(bounds: WindowBounds) -> WindowBounds {
    let width = if bounds.width.is_finite() {
        bounds.width.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_DIMENSION)
    } else {
        DEFAULT_WINDOW_WIDTH
    };
    let height = if bounds.height.is_finite() {
        bounds.height.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_DIMENSION)
    } else {
        DEFAULT_WINDOW_HEIGHT
    };
    WindowBounds {
        width,
        height,
        maximized: bounds.maximized,
    }
}

fn window_state_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("window-state.json"))
}

fn load_window_bounds(app: &AppHandle) -> WindowBounds {
    let Some(path) = window_state_path(app) else { return WindowBounds::default() };
    let Ok(raw) = std::fs::read_to_string(path) else { return WindowBounds::default() };
    serde_json::from_str::<WindowBounds>(&raw)
        .map(sanitize_window_bounds)
        .unwrap_or_default()
}

fn bounds_changed(prev: WindowBounds, next: WindowBounds) -> bool {
    prev.maximized != next.maximized
        || (prev.width - next.width).abs() >= 0.5
        || (prev.height - next.height).abs() >= 0.5
}

fn save_window_bounds(app: &AppHandle, bounds: WindowBounds) {
    let Some(path) = window_state_path(app) else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(&sanitize_window_bounds(bounds)) {
        let _ = std::fs::write(path, json);
    }
}

fn flush_window_bounds(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if !shell.window_bounds_dirty.swap(false, Ordering::AcqRel) {
        return;
    }
    let snapshot = *shell.window_bounds.lock().unwrap_or_else(|e| e.into_inner());
    save_window_bounds(app, snapshot);
}

const PROBE_CACHE_TTL_SECS: u64 = 86_400;
const CACHED_PROBE_UNKNOWN: u8 = 0;
const CACHED_PROBE_FALSE: u8 = 1;
const CACHED_PROBE_TRUE: u8 = 2;

#[derive(Serialize, Deserialize)]
struct CachedProbe {
    origin: String,
    supported: bool,
    saved_at_unix_secs: u64,
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

static MONOTONIC_EPOCH: OnceLock<Instant> = OnceLock::new();

fn monotonic_millis() -> u64 {
    let origin = MONOTONIC_EPOCH.get_or_init(Instant::now);
    (origin.elapsed().as_millis() as u64).max(1)
}

fn monotonic_secs() -> u64 {
    let origin = MONOTONIC_EPOCH.get_or_init(Instant::now);
    origin.elapsed().as_secs().max(1)
}

fn origin_key(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    match url.port_or_known_default() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    }
}

fn parse_cached_probe(raw: &str, expected_origin: &str, now_secs: u64) -> Option<bool> {
    let entry: CachedProbe = serde_json::from_str(raw).ok()?;
    if entry.origin != expected_origin {
        return None;
    }
    if now_secs.saturating_sub(entry.saved_at_unix_secs) > PROBE_CACHE_TTL_SECS {
        return None;
    }
    Some(entry.supported)
}

fn serialize_cached_probe(origin: &str, supported: bool, now_secs: u64) -> Option<String> {
    serde_json::to_string(&CachedProbe {
        origin: origin.to_string(),
        supported,
        saved_at_unix_secs: now_secs,
    })
    .ok()
}

fn probe_cache_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path().app_cache_dir().ok().map(|dir| dir.join("probe-cache.json"))
}

fn load_cached_probe(app: &AppHandle, connection: &Url) -> Option<bool> {
    let path = probe_cache_path(app)?;
    let raw = std::fs::read_to_string(path).ok()?;
    parse_cached_probe(&raw, &origin_key(connection), now_unix_secs())
}

fn save_cached_probe(app: &AppHandle, connection: &Url, supported: bool) {
    let Some(path) = probe_cache_path(app) else { return };
    let Some(serialized) = serialize_cached_probe(&origin_key(connection), supported, now_unix_secs()) else {
        return;
    };
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(path, serialized);
    });
}

struct Shell {
    connection: Url,
    /// Lazily initialized pooled HTTP client so OS cert-store loading never blocks window creation.
    http: OnceLock<reqwest::Client>,
    /// Startup probe status for browser sign-in availability.
    probe_tx: watch::Sender<ProbeState>,
    probe_rx: watch::Receiver<ProbeState>,
    /// Last-known browser sign-in support loaded from disk cache (0=unknown, 1=false, 2=true).
    cached_supported: AtomicU8,
    /// True once a same-origin remote page finishes loading in the main window.
    has_loaded_remote: AtomicBool,
    /// True once an authenticated `/dashboard` page finishes loading in the main window.
    has_loaded_dashboard: AtomicBool,
    /// Loop guard for automatic bounces off `/` back to `/dashboard`.
    public_route_bounces: AtomicU8,
    /// Unix timestamp (seconds) of the last automatic bounce off a public route.
    last_public_bounce_secs: AtomicU64,
    /// Last external browser hand-off & sliding-window limiter for per-URL/burst rate limiting.
    last_external_open: Mutex<ExternalOpenLimiter>,
    /// One-shot, TTL-bounded allow token for Rust-initiated navigations to local Tauri pages.
    pending_local_nav: Mutex<PendingLocalNav>,
    /// Last known logical window size/maximized state, persisted only on close/exit when changed.
    window_bounds: Mutex<WindowBounds>,
    window_bounds_dirty: AtomicBool,
    /// Cached monitor DPI scale factor (f64 bits), updated on ScaleFactorChanged.
    scale_factor_bits: AtomicU64,
    /// The person chose the website's own sign-in page instead.
    embedded: AtomicBool,
    pending: Mutex<Option<(sign_in::Request, sign_in::Intent)>>,
}

impl Shell {
    fn http(&self) -> &reqwest::Client {
        self.http.get_or_init(build_http_client)
    }

    fn effective_probe_state(&self) -> ProbeState {
        let live = *self.probe_rx.borrow();
        if live != ProbeState::Pending {
            return live;
        }
        match self.cached_supported.load(Ordering::Acquire) {
            CACHED_PROBE_TRUE => ProbeState::Ready(true),
            CACHED_PROBE_FALSE => ProbeState::Ready(false),
            _ => ProbeState::Pending,
        }
    }

    fn set_cached_supported(&self, supported: bool) {
        self.cached_supported.store(
            if supported { CACHED_PROBE_TRUE } else { CACHED_PROBE_FALSE },
            Ordering::Release,
        );
    }
}

fn try_build_http_client() -> Result<reqwest::Client, reqwest::Error> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(4)
        .pool_idle_timeout(Duration::from_secs(60))
        .tcp_nodelay(true)
        .tcp_keepalive(Duration::from_secs(30))
        .http2_adaptive_window(true)
        .http2_keep_alive_interval(Duration::from_secs(20))
        .http2_keep_alive_timeout(Duration::from_secs(10))
        .http2_keep_alive_while_idle(true)
        .connect_timeout(Duration::from_secs(5))
        .build()
}

fn build_http_client() -> reqwest::Client {
    try_build_http_client().unwrap_or_else(|_| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn connection() -> Url {
    let raw = option_env!("HIVRA_DESKTOP_CONNECTION").unwrap_or(DEFAULT_CONNECTION);
    Url::parse(raw).unwrap_or_else(|_| Url::parse(DEFAULT_CONNECTION).expect("default connection"))
}

/// Whether an executable path can safely be written without quotes in a desktop
/// Exec key. This deliberately conservative subset covers normal install and
/// AppImage paths; unusual paths keep the plugin's spec-compliant quoting even
/// though xdg-utils' generic opener mishandles that quoting.
#[cfg(any(target_os = "linux", test))]
fn can_use_unquoted_desktop_exec(exec: &str) -> bool {
    !exec.is_empty()
        && exec
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'.' | b'_' | b'-' | b'+' | b'@'))
}

#[cfg(any(target_os = "linux", test))]
fn repair_desktop_entry(contents: &str, exec: &str) -> Option<String> {
    let can_unquote_exec = can_use_unquoted_desktop_exec(exec);
    let quoted = format!("\"{exec}\" %u");
    let replacement = format!("Exec={exec} %u");
    let mut repaired = String::with_capacity(contents.len());
    let mut changed = false;

    for line in contents.split_inclusive('\n') {
        let (body, newline) = line.strip_suffix('\n').map_or((line, ""), |body| (body, "\n"));
        let (body, carriage_return) = body.strip_suffix('\r').map_or((body, ""), |body| (body, "\r"));
        let mut output = body.to_string();
        if let Some((key, value)) = body.split_once('=') {
            if can_unquote_exec && key.trim() == "Exec" && value.trim() == quoted {
                output = replacement.clone();
                changed = true;
            } else if key.trim() == "MimeType" {
                let value = value.trim();
                if !value.is_empty() && !value.ends_with(';') {
                    output = format!("MimeType={value};");
                    changed = true;
                }
            }
        }
        repaired.push_str(&output);
        repaired.push_str(carriage_return);
        repaired.push_str(newline);
    }

    changed.then_some(repaired)
}

/// tauri-plugin-deep-link writes a spec-compliant quoted Exec path, but the
/// generic xdg-open fallback used by several Linux desktops does not implement
/// Exec quoting and then sends the callback to a browser instead of the app.
/// Rewrite simple paths to the compatible unquoted form after registration.
#[cfg(any(target_os = "linux", test))]
fn is_desktop_entry_ready(contents: &str, exec: &str) -> bool {
    if repair_desktop_entry(contents, exec).is_some() {
        return false;
    }
    let expected_exec = if can_use_unquoted_desktop_exec(exec) {
        format!("{exec} %u")
    } else {
        format!("\"{exec}\" %u")
    };
    let mut has_exec = false;
    let mut has_mime = false;
    for line in contents.lines() {
        if let Some((key, value)) = line.split_once('=') {
            let key = key.trim();
            let value = value.trim();
            if key == "Exec" && value == expected_exec {
                has_exec = true;
            } else if key == "MimeType" && value.split(';').any(|entry| entry.trim() == "x-scheme-handler/hivra") && value.ends_with(';') {
                has_mime = true;
            }
        }
    }
    has_exec && has_mime
}

#[cfg(any(target_os = "linux", test))]
fn mimeapps_has_default_handler(contents: &str, mime_type: &str, expected_handler: &str) -> bool {
    let mut in_default_section = false;
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_default_section = line == "[Default Applications]";
            continue;
        }
        if !in_default_section {
            continue;
        }
        if let Some((key, value)) = line.split_once('=') {
            if key.trim() == mime_type {
                let first = value
                    .split(';')
                    .map(str::trim)
                    .find(|entry| !entry.is_empty());
                return first == Some(expected_handler);
            }
        }
    }
    false
}

#[cfg(target_os = "linux")]
fn is_linux_handler_registered(app: &AppHandle) -> bool {
    let Ok(binary) = tauri::utils::platform::current_exe() else { return false };
    let Some(file_name) = binary.file_name().and_then(|name| name.to_str()).map(|n| format!("{n}-handler.desktop")) else {
        return false;
    };
    let exec = app
        .env()
        .appimage
        .clone()
        .unwrap_or_else(|| binary.into_os_string())
        .to_string_lossy()
        .into_owned();
    let Ok(data_dir) = app.path().data_dir() else { return false };
    let target = data_dir.join("applications").join(&file_name);
    let Ok(contents) = std::fs::read_to_string(&target) else { return false };
    if !is_desktop_entry_ready(&contents, &exec) {
        return false;
    }
    let mimeapps_path = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".config")))
        .map(|dir| dir.join("mimeapps.list"));
    if let Some(raw) = mimeapps_path.and_then(|p| std::fs::read_to_string(p).ok()) {
        if mimeapps_has_default_handler(&raw, "x-scheme-handler/hivra", &file_name) {
            return true;
        }
    }
    std::process::Command::new("xdg-mime")
        .args(["query", "default", "x-scheme-handler/hivra"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .is_some_and(|out| String::from_utf8_lossy(&out.stdout).trim() == file_name)
}

#[cfg(target_os = "linux")]
fn repair_linux_handler_exec(app: &AppHandle) -> Result<(), String> {
    let binary = tauri::utils::platform::current_exe().map_err(|error| error.to_string())?;
    let file_name = format!(
        "{}-handler.desktop",
        binary.file_name().and_then(|name| name.to_str()).ok_or("the executable has no UTF-8 file name")?
    );
    let exec = app
        .env()
        .appimage
        .clone()
        .unwrap_or_else(|| binary.into_os_string())
        .to_string_lossy()
        .into_owned();
    let target = app
        .path()
        .data_dir()
        .map_err(|error| error.to_string())?
        .join("applications")
        .join(&file_name);
    let contents = std::fs::read_to_string(&target).map_err(|error| error.to_string())?;
    let Some(repaired) = repair_desktop_entry(&contents, &exec) else { return Ok(()) };
    std::fs::write(&target, repaired).map_err(|error| error.to_string())?;
    if let Some(applications) = target.parent() {
        let _ = std::process::Command::new("update-desktop-database").arg(applications).status();
    }

    // Newer xdg-utils validates the executable before writing the default. The
    // plugin invokes xdg-mime before this repair, so repeat the association now
    // that the desktop entry is in the compatible form.
    let status = std::process::Command::new("xdg-mime")
        .args(["default", &file_name, "x-scheme-handler/hivra"])
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("xdg-mime exited with {status}"))
    }
}

/// An address of the app's own pages, for navigating back to them.
fn local_page(page: &str) -> Url {
    let base = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    Url::parse(base).and_then(|base| base.join(page)).expect("local page")
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

fn show(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn navigate(app: &AppHandle, url: Url) {
    let shell = app.state::<Shell>();
    let Some(window) = main_window(app) else {
        shell
            .pending_local_nav
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .disarm();
        return;
    };
    shell
        .pending_local_nav
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .arm(&url, monotonic_millis());
    if window.navigate(url.clone()).is_err() {
        shell
            .pending_local_nav
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .disarm_if_matching(&url);
    }
}

fn fail(app: &AppHandle, message: &str) {
    let _ = app.emit_to("main", "sign-in-failed", message.to_string());
}

/// Asks the website whether browser sign-in is on: a switched-off site answers
/// 404, a switched-on one refuses an empty request with 400. Runs in parallel
/// with window startup so the dashboard loads as soon as the webview is ready.
async fn run_probe(app: AppHandle) -> ProbeState {
    let shell = app.state::<Shell>();
    let Some(url) = sign_in::exchange_url(&shell.connection) else {
        let state = ProbeState::Ready(false);
        let _ = shell.probe_tx.send(state);
        return state;
    };
    let outcome = shell
        .http()
        .post(url)
        .header("content-type", "application/json")
        .body("{}")
        .timeout(Duration::from_secs(5))
        .send()
        .await;
    let state = match outcome {
        Ok(response) => {
            let supported = response.status().as_u16() == 400;
            let next_code = if supported { CACHED_PROBE_TRUE } else { CACHED_PROBE_FALSE };
            let prev_code = shell.cached_supported.load(Ordering::Acquire);
            shell.set_cached_supported(supported);
            if prev_code != next_code {
                save_cached_probe(&app, &shell.connection, supported);
            }
            ProbeState::Ready(supported)
        }
        Err(_) => ProbeState::Unreachable,
    };
    let _ = shell.probe_tx.send(state);
    state
}

#[tauri::command]
async fn open_hivra(app: AppHandle, retry: Option<bool>) -> Result<(), String> {
    let is_retry = retry.unwrap_or(false);
    let state = *app.state::<Shell>().probe_rx.borrow();
    if is_retry || state == ProbeState::Unreachable {
        let next = run_probe(app.clone()).await;
        if next == ProbeState::Unreachable {
            return Err("Couldn't reach Hivra. Check your internet connection and try again.".into());
        }
    }
    let shell = app.state::<Shell>();
    shell.public_route_bounces.store(0, Ordering::Release);
    shell.last_public_bounce_secs.store(0, Ordering::Release);
    let connection = shell.connection.clone();
    navigate(&app, connection);
    Ok(())
}

#[tauri::command]
async fn begin_sign_in(app: AppHandle, intent: String) -> Result<(), String> {
    let url = {
        let shell = app.state::<Shell>();
        let intent = sign_in::Intent::parse(&intent);
        let request = sign_in::Request::new();
        let url = request
            .browser_url(&shell.connection, intent)
            .ok_or("This connection can't open browser sign-in.")?;
        *shell.pending.lock().unwrap_or_else(|e| e.into_inner()) = Some((request, intent));
        url
    };
    let open_app = app.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        open_app
            .opener()
            .open_url(url.as_str(), None::<&str>)
            .map_err(|_| "Couldn't open your browser.".to_string())
    })
    .await
    .map_err(|_| "Couldn't open your browser.".to_string())
    .and_then(|inner| inner);
    if res.is_err() {
        *app.state::<Shell>().pending.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
    res
}

fn reopen_url(
    pending: &Option<(sign_in::Request, sign_in::Intent)>,
    connection: &Url,
) -> Option<Url> {
    pending.as_ref().and_then(|(request, intent)| request.browser_url(connection, *intent))
}

#[tauri::command]
async fn reopen_browser(app: AppHandle) -> Result<(), String> {
    let url = {
        let shell = app.state::<Shell>();
        let pending = shell.pending.lock().unwrap_or_else(|e| e.into_inner());
        reopen_url(&pending, &shell.connection)
    };
    if let Some(url) = url {
        let open_app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            open_app
                .opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|_| "Couldn't open your browser.".to_string())
        })
        .await
        .map_err(|_| "Couldn't open your browser.".to_string())??;
    }
    Ok(())
}

#[tauri::command]
fn cancel_sign_in(app: AppHandle) {
    *app.state::<Shell>().pending.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

#[tauri::command]
fn use_embedded_sign_in(app: AppHandle) {
    let shell = app.state::<Shell>();
    *shell.pending.lock().unwrap_or_else(|e| e.into_inner()) = None;
    shell.public_route_bounces.store(0, Ordering::Release);
    shell.last_public_bounce_secs.store(0, Ordering::Release);
    shell.embedded.store(true, Ordering::Release);
    if let Ok(url) = shell.connection.join("/sign-in") {
        navigate(&app, url);
    }
}

fn take_matching_pending(
    pending: &mut Option<(sign_in::Request, sign_in::Intent)>,
    state: &str,
) -> Option<(sign_in::Request, sign_in::Intent)> {
    if pending.as_ref().is_some_and(|(request, _)| request.state == state) {
        pending.take()
    } else {
        None
    }
}

fn confirm_and_connect_agents(app: &AppHandle, agents_req: host_mode::AgentsConnectDeepLink) {
    let app_handle = app.clone();
    let msg = format!(
        "Sign in your local Hivra CLI (~/.hivra/cli.json) and add the Hivra MCP server for {}?",
        agents_req.hub_url
    );
    app.dialog()
        .message(msg)
        .title("Connect Coding Agents to Hivra?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Connect Agents".to_string(),
            "Cancel".to_string(),
        ))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            let http = app_handle.state::<Shell>().http().clone();
            tauri::async_runtime::spawn(async move {
                match host_mode::connect_coding_agents_from_deep_link(agents_req, http).await {
                    Ok(names) => eprintln!("hivra: connected coding agents: {}", names.join(", ")),
                    Err(err) => eprintln!("hivra: coding agent connect failed: {err}"),
                }
            });
        });
}

fn confirm_and_enable_host(app: &AppHandle, host_req: host_mode::HostEnableDeepLink) {
    let app_handle = app.clone();
    let mut perms = Vec::new();
    if host_req.settings.allow_remote_commands {
        perms.push("remote terminal commands");
    }
    if host_req.settings.allow_screen_stream {
        perms.push("desktop screen capture");
    }
    if host_req.settings.allow_agents {
        perms.push("coding-agent access");
    }
    let msg = format!(
        "Pair this computer with {}?\n\nRequested permissions: {}.",
        host_req.hub_url,
        if perms.is_empty() { "none".to_string() } else { perms.join(", ") }
    );
    app.dialog()
        .message(msg)
        .title("Enable Hivra Host Mode?")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Enable Host Mode".to_string(),
            "Cancel".to_string(),
        ))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            let nav_handle = app_handle.clone();
            let http = app_handle.state::<Shell>().http().clone();
            tauri::async_runtime::spawn(async move {
                let manager = Arc::clone(&*nav_handle.state::<Arc<host_mode::HostModeManager>>());
                if let Err(err) = manager.enable_from_deep_link(host_req, http).await {
                    eprintln!("hivra: host mode deep-link enable failed: {err}");
                }
            });
        });
}

fn handle_link(app: &AppHandle, url: &Url) {
    let allowed = app.state::<Shell>().connection.clone();
    if let Some(agents_req) = host_mode::parse_agents_connect_deep_link_with_allowed(url, Some(&allowed)) {
        show(app);
        confirm_and_connect_agents(app, agents_req);
        return;
    }
    if let Some(host_req) = host_mode::parse_host_enable_deep_link_with_allowed(url, Some(&allowed)) {
        show(app);
        confirm_and_enable_host(app, host_req);
        return;
    }
    let Some(callback) = sign_in::callback(url) else { return };
    show(app);
    let shell = app.state::<Shell>();
    let pending = take_matching_pending(&mut shell.pending.lock().unwrap_or_else(|e| e.into_inner()), &callback.state);
    let Some((request, _)) = pending else {
        // Never log the callback itself: its code is a sign-in credential.
        eprintln!("hivra: ignored an out-of-date browser sign-in callback");
        fail(app, "That sign-in link is out of date. Please try again.");
        return;
    };
    let app = app.clone();
    let connection = shell.connection.clone();
    let http = shell.http().clone();
    tauri::async_runtime::spawn(async move {
        let _ = app.emit_to("main", "sign-in-finishing", ());
        match exchange(&http, &connection, &callback.code, &request.verifier).await {
            Ok(finish) => navigate(&app, finish),
            Err(message) => fail(&app, &message),
        }
    });
}

#[derive(Serialize)]
struct ExchangeRequest<'a> {
    code: &'a str,
    verifier: &'a str,
}

#[derive(Deserialize)]
struct SessionTicketData {
    ticket: Option<String>,
}

#[derive(Deserialize)]
struct SessionTicketEnvelope {
    data: Option<SessionTicketData>,
}

impl SessionTicketEnvelope {
    fn into_ticket(self) -> Option<String> {
        self.data
            .and_then(|d| d.ticket)
            .filter(|t| !t.is_empty())
    }
}

async fn exchange(http: &reqwest::Client, connection: &Url, code: &str, verifier: &str) -> Result<Url, String> {
    let url = sign_in::exchange_url(connection).ok_or("This connection can't finish browser sign-in.")?;
    let payload = ExchangeRequest { code, verifier };
    let response = http
        .post(url)
        .json(&payload)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|_| "Couldn't reach Hivra. Check your connection and try again.".to_string())?;
    if response.status().as_u16() != 200 {
        return Err("That sign-in has expired. Please try again.".into());
    }
    let body: SessionTicketEnvelope = response
        .json()
        .await
        .map_err(|_| "That sign-in has expired. Please try again.".to_string())?;
    let ticket = body.into_ticket().ok_or("That sign-in has expired. Please try again.")?;
    sign_in::finish_url(connection, &ticket).ok_or_else(|| "That sign-in has expired. Please try again.".into())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NewWindowAction {
    NavigateMain,
    OpenExternalBrowser,
    Deny,
}

fn same_origin(left: &Url, right: &Url) -> bool {
    sign_in::matches_connection_host_and_port(left, right)
}

fn new_window_action(url: &Url, connection: &Url) -> NewWindowAction {
    if url.scheme() != "https" && url.scheme() != "http" {
        return NewWindowAction::Deny;
    }
    if sign_in::has_credentials(url) || is_local_app_url(url) {
        return NewWindowAction::Deny;
    }
    if same_origin(url, connection) {
        if sign_in::is_desktop_app_route(url) {
            NewWindowAction::NavigateMain
        } else if sign_in::is_valid_public_route_for_browser(url, connection) {
            NewWindowAction::OpenExternalBrowser
        } else {
            NewWindowAction::Deny
        }
    } else {
        NewWindowAction::OpenExternalBrowser
    }
}

fn should_reset_embedded(url: &Url, connection: &Url) -> bool {
    sign_in::is_post_auth_workspace_route(url, connection)
}

/// If `url` matches the connection origin via a trailing DNS dot (e.g. `https://hivra.cloud./dashboard`),
/// returns the equivalent URL on the canonical `connection` host so the WebView never commits
/// a trailing-dot origin that disagrees with strict origin checks.
fn canonicalize_trailing_dot_connection_url(url: &Url, connection: &Url) -> Option<Url> {
    if !sign_in::matches_connection_host_and_port(url, connection) {
        return None;
    }
    let host = url.host_str()?;
    let canonical_host = connection.host_str()?;
    if !host.ends_with('.') || canonical_host.ends_with('.') {
        return None;
    }
    let mut canonical = url.clone();
    canonical.set_host(Some(canonical_host)).ok()?;
    Some(canonical)
}

#[cfg(any(not(windows), test))]
fn window_background_color(dark: bool) -> tauri::window::Color {
    if dark {
        tauri::window::Color(23, 23, 23, 255)
    } else {
        tauri::window::Color(247, 247, 247, 255)
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_dark_preference(gtk_theme_env: Option<&str>, settings_ini: Option<&str>) -> bool {
    if let Some(theme) = gtk_theme_env {
        if theme.to_ascii_lowercase().contains("dark") {
            return true;
        }
    }
    if let Some(ini) = settings_ini {
        for line in ini.lines() {
            if let Some((key, value)) = line.split_once('=') {
                if key.trim().eq_ignore_ascii_case("gtk-application-prefer-dark-theme") {
                    let v = value.trim();
                    return v == "1" || v.eq_ignore_ascii_case("true");
                }
            }
        }
    }
    false
}

#[cfg(not(windows))]
fn detect_system_dark_mode() -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, c_void, CStr};
        type CFTypeRef = *const c_void;
        type CFStringRef = *const c_void;
        type CFTypeID = usize;
        const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            static kCFPreferencesAnyApplication: CFStringRef;
            fn CFStringCreateWithCString(
                alloc: CFTypeRef,
                c_str: *const c_char,
                encoding: u32,
            ) -> CFStringRef;
            fn CFPreferencesCopyAppValue(
                key: CFStringRef,
                application_id: CFStringRef,
            ) -> CFTypeRef;
            fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
            fn CFStringGetTypeID() -> CFTypeID;
            fn CFStringGetCString(
                the_string: CFStringRef,
                buffer: *mut c_char,
                buffer_size: isize,
                encoding: u32,
            ) -> bool;
            fn CFRelease(cf: CFTypeRef);
        }

        unsafe {
            let key = CFStringCreateWithCString(
                std::ptr::null(),
                b"AppleInterfaceStyle\0".as_ptr().cast(),
                K_CF_STRING_ENCODING_UTF8,
            );
            if key.is_null() {
                return false;
            }
            let val = CFPreferencesCopyAppValue(key, kCFPreferencesAnyApplication);
            CFRelease(key);
            if val.is_null() {
                return false;
            }
            let mut is_dark = false;
            if CFGetTypeID(val) == CFStringGetTypeID() {
                let mut buf = [0 as c_char; 32];
                if CFStringGetCString(val, buf.as_mut_ptr(), buf.len() as isize, K_CF_STRING_ENCODING_UTF8) {
                    if let Ok(style) = CStr::from_ptr(buf.as_ptr()).to_str() {
                        is_dark = style.eq_ignore_ascii_case("dark");
                    }
                }
            }
            CFRelease(val);
            is_dark
        }
    }
    #[cfg(target_os = "linux")]
    {
        let gtk_theme = std::env::var("GTK_THEME").ok();
        let config_dir = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".config")));
        let gtk3_ini = config_dir
            .as_ref()
            .and_then(|dir| std::fs::read_to_string(dir.join("gtk-3.0").join("settings.ini")).ok());
        if parse_linux_dark_preference(gtk_theme.as_deref(), gtk3_ini.as_deref()) {
            return true;
        }
        let gtk4_ini = config_dir
            .as_ref()
            .and_then(|dir| std::fs::read_to_string(dir.join("gtk-4.0").join("settings.ini")).ok());
        parse_linux_dark_preference(None, gtk4_ini.as_deref())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

const LINUX_PERF_CSS: &str = "html[data-hivra-platform=\"linux\"]{--hg-glass-blur:0px;--hg-glass:var(--hg-surface);--hg-glass-strong:var(--hg-surface-2)}html[data-hivra-platform=\"linux\"] *{-webkit-backdrop-filter:none!important;backdrop-filter:none!important}html[data-hivra-platform=\"linux\"] body::before{filter:none}html[data-hivra-platform=\"linux\"] .hg-glass,html[data-hivra-platform=\"linux\"] .etched-card{background:var(--hg-surface)}html[data-hivra-platform=\"linux\"] .hg-glass-strong,html[data-hivra-platform=\"linux\"] .chat-input-composer,html[data-hivra-platform=\"linux\"] .chat-input-drop-overlay{background:var(--hg-surface-2)}";

fn desktop_init_script(platform_name: &str, connection_origin: &str) -> String {
    let origin_json = serde_json::to_string(connection_origin).unwrap_or_else(|_| "\"\"".to_string());
    let linux_block = if platform_name == "linux" {
        let css_json = serde_json::to_string(LINUX_PERF_CSS).unwrap_or_else(|_| "\"\"".to_string());
        format!(
            "d.style.setProperty('--hg-glass-blur','0px');if(!document.getElementById('hivra-linux-perf')){{var s=document.createElement('style');s.id='hivra-linux-perf';s.textContent={css_json};(document.head||d).appendChild(s);}}"
        )
    } else {
        String::new()
    };
    let is_mac = if platform_name == "macos" { "true" } else { "false" };
    let route_guard = concat!(
        "if(o&&!window.__hivraRouteGuardBound){",
        "var nh=function(h){return(h||'').replace(/[A-Z]/g,function(c){return c.toLowerCase();}).replace(/\\.+$/,'');};",
        "var ou=null;try{ou=new URL(o);}catch(_){}",
        "var sameOrg=function(u){return!!ou&&u.protocol===ou.protocol&&nh(u.hostname)===nh(ou.hostname)&&(u.port||'')===(ou.port||'');};",
        "if(sameOrg(location)){",
        "window.__hivraRouteGuardBound=true;",
        "var AP=['/dashboard','/desktop','/sign-in','/sign-up','/login','/auth','/api','/clerk-assets','/get-started','/checkout','/wake','/enroll','/offline'];",
        "var cleanPath=function(pn){if(!pn||/%(?:2f|2e|5c|25)/i.test(pn)||pn.indexOf('\\\\')!==-1||/[\\x00-\\x1f\\x7f]/.test(pn))return null;var l=pn.replace(/\\/+/g,'/').replace(/[A-Z]/g,function(c){return c.toLowerCase();});return l||'/';};",
        "var mp=function(pn,list){var l=cleanPath(pn);if(!l)return false;for(var i=0;i<list.length;i++){var x=list[i];if(l===x||l.indexOf(x+'/')===0)return true;}return false;};",
        "var isApp=function(pn){return mp(pn,AP);};",
        "var isAuth=function(pn){return mp(pn,['/sign-in','/sign-up']);};",
        "var isPostAuth=function(pn){return mp(pn,['/dashboard','/desktop/finish','/wake']);};",
        "var isSafeBack=function(pn){return mp(pn,['/dashboard','/wake']);};",
        "document.addEventListener('click',function(e){",
        "if(e.defaultPrevented)return;",
        "var el=e.target&&e.target.closest?e.target.closest('a[href]'):null;",
        "if(!el)return;",
        "var u;try{u=new URL(el.href,location.href);}catch(_){return;}",
        "if(!sameOrg(u)||isApp(u.pathname))return;",
        "if(!e.isTrusted){e.preventDefault();e.stopImmediatePropagation();return;}",
        "if(e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey||el.hasAttribute('download'))return;",
        "e.preventDefault();e.stopImmediatePropagation();",
        "var cp=cleanPath(u.pathname);",
        "if(cp&&cp!=='/'&&!u.username&&!u.password){window.open(u.href,'_blank','noopener,noreferrer');}",
        "else{location.replace(o+'/');}",
        "},true);",
        "var prevPath=location.pathname;",
        "var prevHref=location.pathname+location.search+location.hash;",
        "var hp=History.prototype;",
        "var origPush=hp.pushState;",
        "var origReplace=hp.replaceState;",
        "var checkSpa=function(fromPath,fromHref){",
        "if(!sameOrg(location))return;",
        "var cur=location.pathname;",
        "if(!isApp(cur)){",
        "if(cleanPath(cur)==='/'){location.replace(o+'/');return;}",
        "location.replace(isSafeBack(fromPath)?o+fromHref:o+'/');",
        "return;",
        "}",
        "if((!isAuth(fromPath)&&isAuth(cur))||(!isPostAuth(fromPath)&&isPostAuth(cur))){location.replace(location.href);return;}",
        "prevPath=cur;",
        "prevHref=location.pathname+location.search+location.hash;",
        "};",
        "hp.pushState=function(s,t,u){var fp=prevPath,fh=prevHref;var r=origPush.apply(this,arguments);if(this===history&&arguments.length>=3&&u!=null)checkSpa(fp,fh);return r;};",
        "hp.replaceState=function(s,t,u){var fp=prevPath,fh=prevHref;var r=origReplace.apply(this,arguments);if(this===history&&arguments.length>=3&&u!=null)checkSpa(fp,fh);return r;};",
        "window.addEventListener('popstate',function(){checkSpa(prevPath,prevHref);});",
        "if(window.navigation&&typeof window.navigation.addEventListener==='function'){window.navigation.addEventListener('navigatesuccess',function(){checkSpa(prevPath,prevHref);});}",
        "}}"
    );
    format!(
        "(function(){{var p='{platform_name}';var o={origin_json};var a=function(){{var d=document.documentElement;if(!d)return;d.dataset.hivraPlatform=p;{linux_block}if(o&&(location.protocol==='tauri:'||location.hostname==='tauri.localhost')&&!document.getElementById('hivra-preconnect')){{var h=document.head||d;var l1=document.createElement('link');l1.id='hivra-preconnect';l1.rel='preconnect';l1.href=o;l1.crossOrigin='anonymous';var l2=document.createElement('link');l2.rel='dns-prefetch';l2.href=o;h.appendChild(l1);h.appendChild(l2);}}}};a();if(!document.documentElement)document.addEventListener('DOMContentLoaded',a,{{once:true}});{route_guard}if(!window.__hivraNavBound){{window.__hivraNavBound=true;var m={is_mac};window.addEventListener('keydown',function(e){{if(e.defaultPrevented)return;var t=e.target;if(t&&(t.tagName==='INPUT'||t.tagName==='TEXTAREA'||t.tagName==='SELECT'||t.isContentEditable||(t.closest&&t.closest('.xterm,[data-hivra-terminal]'))))return;if(m){{if(e.metaKey&&!e.ctrlKey&&!e.altKey&&!e.shiftKey){{if(e.key==='['){{e.preventDefault();history.back();}}else if(e.key===']'){{e.preventDefault();history.forward();}}else if(e.key==='r'||e.key==='R'){{e.preventDefault();location.reload();}}}}}}else{{if(e.altKey&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey){{if(e.key==='ArrowLeft'){{e.preventDefault();history.back();}}else if(e.key==='ArrowRight'){{e.preventDefault();history.forward();}}}}else if((e.ctrlKey&&!e.altKey&&!e.metaKey&&!e.shiftKey&&(e.key==='r'||e.key==='R'))||(!e.ctrlKey&&!e.altKey&&!e.metaKey&&e.key==='F5')){{e.preventDefault();location.reload();}}}}}},false);}}}})();"
    )
}

fn build_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let bounds = load_window_bounds(app);
    let connection_origin = {
        let shell = app.state::<Shell>();
        *shell.window_bounds.lock().unwrap_or_else(|e| e.into_inner()) = bounds;
        // Prime the initial WebviewUrl::App("index.html") navigation without a 5s TTL so slow
        // cold WebView2 launches never deadlock blank before the initial local page commits.
        shell
            .pending_local_nav
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .arm_startup(&local_page("index.html"));
        shell.connection.origin().ascii_serialization()
    };
    let handle = app.clone();
    let page_load_handle = app.clone();
    let new_window_handle = app.clone();
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Hivra")
        .inner_size(bounds.width, bounds.height)
        .min_inner_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT)
        .maximized(bounds.maximized)
        .user_agent(USER_AGENT)
        .zoom_hotkeys_enabled(true)
        // Mica needs transparency on Windows. Linux WebKitGTK only composites a
        // transparent window reliably under a compositor, so it stays opaque there.
        .transparent(cfg!(windows))
        .initialization_script(desktop_init_script(platform(), &connection_origin))
        .on_navigation(move |url| {
            let shell = handle.state::<Shell>();
            let current_url = handle
                .get_webview_window("main")
                .and_then(|w| w.url().ok());
            if url.scheme() == "hivra" {
                let current_is_trusted = current_url
                    .as_ref()
                    .is_some_and(|current| is_strict_same_origin(current, &shell.connection));
                if current_is_trusted {
                    if let Some(agents_req) = host_mode::parse_agents_connect_deep_link_with_allowed(url, Some(&shell.connection)) {
                        confirm_and_connect_agents(&handle, agents_req);
                        return false;
                    }
                    if let Some(host_req) = host_mode::parse_host_enable_deep_link_with_allowed(url, Some(&shell.connection)) {
                        confirm_and_enable_host(&handle, host_req);
                        return false;
                    }
                }
                return false;
            }
            let pending_local = if is_local_app_url(url) {
                shell
                    .pending_local_nav
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .try_consume(url, monotonic_millis())
            } else {
                None
            };
            if !is_navigation_scheme_and_origin_allowed(url, current_url.as_ref(), pending_local.as_deref()) {
                return false;
            }
            if is_local_app_url(url) || url.as_str() == "about:blank" {
                return true;
            }
            if sign_in::is_desktop_app_route(url) {
                if let Some(canonical) = canonicalize_trailing_dot_connection_url(url, &shell.connection) {
                    let handle = handle.clone();
                    tauri::async_runtime::spawn(async move { navigate(&handle, canonical) });
                    return false;
                }
            }
            let embedded = shell.embedded.load(Ordering::Acquire);
            if sign_in::is_same_origin_public_route(url, &shell.connection) {
                let has_dashboard = shell.has_loaded_dashboard.load(Ordering::Acquire);
                let bounces = effective_public_route_bounces(
                    &shell.public_route_bounces,
                    &shell.last_public_bounce_secs,
                    monotonic_secs(),
                );
                match decide_public_route_action(
                    url,
                    &shell.connection,
                    has_dashboard,
                    bounces,
                    shell.effective_probe_state(),
                    embedded,
                ) {
                    PublicRouteAction::Allow => return true,
                    PublicRouteAction::RedirectDashboard => {
                        shell.public_route_bounces.fetch_add(1, Ordering::AcqRel);
                        shell.last_public_bounce_secs.store(monotonic_secs(), Ordering::Release);
                        if let Some(dashboard) = sign_in::dashboard_url(&shell.connection) {
                            let handle = handle.clone();
                            tauri::async_runtime::spawn(async move { navigate(&handle, dashboard) });
                        }
                        return false;
                    }
                    PublicRouteAction::RedirectWelcome => {
                        shell.has_loaded_dashboard.store(false, Ordering::Release);
                        let handle = handle.clone();
                        tauri::async_runtime::spawn(async move { navigate(&handle, local_page("welcome.html")) });
                        return false;
                    }
                    PublicRouteAction::WaitForProbe => {
                        shell.has_loaded_dashboard.store(false, Ordering::Release);
                        let handle = handle.clone();
                        let connection = shell.connection.clone();
                        let fallback_sign_in = sign_in::sign_in_url(&shell.connection);
                        let mut rx = shell.probe_rx.clone();
                        tauri::async_runtime::spawn(async move {
                            let mut state = *rx.borrow_and_update();
                            while state == ProbeState::Pending && rx.changed().await.is_ok() {
                                state = *rx.borrow_and_update();
                            }
                            let current = main_window(&handle).and_then(|w| w.url().ok());
                            let embedded_now = handle.state::<Shell>().embedded.load(Ordering::Acquire);
                            if !should_apply_pending_probe_navigation(current.as_ref(), &connection, embedded_now) {
                                return;
                            }
                            match state {
                                ProbeState::Ready(true) => navigate(&handle, local_page("welcome.html")),
                                ProbeState::Ready(false) => {
                                    if let Some(sign_in) = fallback_sign_in {
                                        navigate(&handle, sign_in);
                                    }
                                }
                                ProbeState::Unreachable | ProbeState::Pending => {
                                    navigate(&handle, local_page("index.html?offline=1"))
                                }
                            }
                        });
                        return false;
                    }
                    PublicRouteAction::RedirectSignIn => {
                        shell.public_route_bounces.fetch_add(1, Ordering::AcqRel);
                        shell.last_public_bounce_secs.store(monotonic_secs(), Ordering::Release);
                        shell.has_loaded_dashboard.store(false, Ordering::Release);
                        if let Some(sign_in) = sign_in::sign_in_url(&shell.connection) {
                            let handle = handle.clone();
                            tauri::async_runtime::spawn(async move { navigate(&handle, sign_in) });
                        }
                        return false;
                    }
                    PublicRouteAction::ShowOfflineFallback => {
                        shell.has_loaded_dashboard.store(false, Ordering::Release);
                        let handle = handle.clone();
                        tauri::async_runtime::spawn(async move {
                            navigate(&handle, local_page("index.html?offline=1"))
                        });
                        return false;
                    }
                }
            }
            if sign_in::is_sign_in_page(url, &shell.connection) {
                shell.has_loaded_dashboard.store(false, Ordering::Release);
                match decide_sign_in_interception(shell.effective_probe_state(), embedded) {
                    SignInRouteAction::RedirectWelcome => {
                        let handle = handle.clone();
                        tauri::async_runtime::spawn(async move { navigate(&handle, local_page("welcome.html")) });
                        return false;
                    }
                    SignInRouteAction::WaitForProbe => {
                        let handle = handle.clone();
                        let connection = shell.connection.clone();
                        let target_url = url.clone();
                        let mut rx = shell.probe_rx.clone();
                        tauri::async_runtime::spawn(async move {
                            let mut state = *rx.borrow_and_update();
                            while state == ProbeState::Pending && rx.changed().await.is_ok() {
                                state = *rx.borrow_and_update();
                            }
                            let current = main_window(&handle).and_then(|w| w.url().ok());
                            let embedded_now = handle.state::<Shell>().embedded.load(Ordering::Acquire);
                            if !should_apply_pending_probe_navigation(current.as_ref(), &connection, embedded_now) {
                                return;
                            }
                            match state {
                                ProbeState::Ready(true) => navigate(&handle, local_page("welcome.html")),
                                ProbeState::Ready(false) => navigate(&handle, target_url),
                                ProbeState::Unreachable | ProbeState::Pending => {
                                    navigate(&handle, local_page("index.html?offline=1"))
                                }
                            }
                        });
                        return false;
                    }
                    SignInRouteAction::Allow => return true,
                }
            }
            true
        })
        .on_page_load(move |_window, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let shell = page_load_handle.state::<Shell>();
                let url = payload.url();
                shell
                    .pending_local_nav
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .on_page_load_finished(url, monotonic_millis());
                if same_origin(url, &shell.connection) {
                    if sign_in::is_desktop_app_route(url) {
                        if is_strict_same_origin(url, &shell.connection) {
                            shell.has_loaded_remote.store(true, Ordering::Release);
                        }
                        if should_reset_embedded(url, &shell.connection) {
                            shell.embedded.store(false, Ordering::Release);
                        }
                        let last_bounce = shell.last_public_bounce_secs.load(Ordering::Acquire);
                        if should_reset_public_route_bounces(last_bounce, monotonic_secs()) {
                            shell.public_route_bounces.store(0, Ordering::Release);
                        }
                        if sign_in::normalized_route_path(url)
                            .is_some_and(|p| p == "/dashboard" || p.starts_with("/dashboard/"))
                        {
                            shell.has_loaded_dashboard.store(true, Ordering::Release);
                        } else if sign_in::is_sign_in_page(url, &shell.connection) {
                            shell.has_loaded_dashboard.store(false, Ordering::Release);
                        }
                    } else {
                        let has_dashboard = shell.has_loaded_dashboard.load(Ordering::Acquire);
                        let bounces = effective_public_route_bounces(
                            &shell.public_route_bounces,
                            &shell.last_public_bounce_secs,
                            monotonic_secs(),
                        );
                        let embedded = shell.embedded.load(Ordering::Acquire);
                        let probe_state = shell.effective_probe_state();
                        match decide_public_route_action(
                            url,
                            &shell.connection,
                            has_dashboard,
                            bounces,
                            probe_state,
                            embedded,
                        ) {
                            PublicRouteAction::RedirectDashboard => {
                                shell.public_route_bounces.fetch_add(1, Ordering::AcqRel);
                                shell.last_public_bounce_secs.store(monotonic_secs(), Ordering::Release);
                                if let Some(dashboard) = sign_in::dashboard_url(&shell.connection) {
                                    let handle = page_load_handle.clone();
                                    tauri::async_runtime::spawn(async move { navigate(&handle, dashboard) });
                                }
                            }
                            PublicRouteAction::RedirectWelcome => {
                                shell.has_loaded_dashboard.store(false, Ordering::Release);
                                let handle = page_load_handle.clone();
                                tauri::async_runtime::spawn(async move { navigate(&handle, local_page("welcome.html")) });
                            }
                            PublicRouteAction::WaitForProbe => {
                                shell.has_loaded_dashboard.store(false, Ordering::Release);
                                let handle = page_load_handle.clone();
                                let connection = shell.connection.clone();
                                let fallback_sign_in = sign_in::sign_in_url(&shell.connection);
                                let mut rx = shell.probe_rx.clone();
                                tauri::async_runtime::spawn(async move {
                                    let mut state = *rx.borrow_and_update();
                                    while state == ProbeState::Pending && rx.changed().await.is_ok() {
                                        state = *rx.borrow_and_update();
                                    }
                                    let current = main_window(&handle).and_then(|w| w.url().ok());
                                    let embedded_now = handle.state::<Shell>().embedded.load(Ordering::Acquire);
                                    if !should_apply_pending_probe_navigation(current.as_ref(), &connection, embedded_now) {
                                        return;
                                    }
                                    match state {
                                        ProbeState::Ready(true) => navigate(&handle, local_page("welcome.html")),
                                        ProbeState::Ready(false) => {
                                            if let Some(sign_in) = fallback_sign_in {
                                                navigate(&handle, sign_in);
                                            }
                                        }
                                        ProbeState::Unreachable | ProbeState::Pending => {
                                            navigate(&handle, local_page("index.html?offline=1"))
                                        }
                                    }
                                });
                            }
                            PublicRouteAction::RedirectSignIn => {
                                shell.public_route_bounces.fetch_add(1, Ordering::AcqRel);
                                shell.last_public_bounce_secs.store(monotonic_secs(), Ordering::Release);
                                shell.has_loaded_dashboard.store(false, Ordering::Release);
                                if let Some(sign_in) = sign_in::sign_in_url(&shell.connection) {
                                    let handle = page_load_handle.clone();
                                    tauri::async_runtime::spawn(async move { navigate(&handle, sign_in) });
                                }
                            }
                            PublicRouteAction::ShowOfflineFallback => {
                                shell.has_loaded_dashboard.store(false, Ordering::Release);
                                let handle = page_load_handle.clone();
                                tauri::async_runtime::spawn(async move {
                                    navigate(&handle, local_page("index.html?offline=1"))
                                });
                            }
                            PublicRouteAction::Allow => {}
                        }
                    }
                }
            }
        })
        .on_new_window(move |url, _features| {
            let connection = new_window_handle.state::<Shell>().connection.clone();
            match new_window_action(&url, &connection) {
                NewWindowAction::NavigateMain => {
                    let target = canonicalize_trailing_dot_connection_url(&url, &connection).unwrap_or(url);
                    let handle = new_window_handle.clone();
                    tauri::async_runtime::spawn(async move { navigate(&handle, target) });
                    NewWindowResponse::Deny
                }
                NewWindowAction::OpenExternalBrowser => {
                    let shell = new_window_handle.state::<Shell>();
                    let target = url.to_string();
                    if try_claim_external_open_for_url(&shell.last_external_open, &target, monotonic_millis()) {
                        let open_handle = new_window_handle.clone();
                        tauri::async_runtime::spawn_blocking(move || {
                            if let Err(error) = open_handle.opener().open_url(&target, None::<&str>) {
                                eprintln!("hivra: couldn't open external link in browser: {error}");
                            }
                        });
                    }
                    NewWindowResponse::Deny
                }
                NewWindowAction::Deny => NewWindowResponse::Deny,
            }
        })
;
    #[cfg(windows)]
    let builder = builder.additional_browser_args(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,msEdgeEdgeShoppingAssistant,msEdgeMiniMenu,msEdgeVisualSearch --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
    );
    #[cfg(not(windows))]
    let builder = builder.background_color(window_background_color(detect_system_dark_mode()));
    let window = match builder.build() {
        Ok(window) => window,
        Err(error) => {
            app.state::<Shell>()
                .pending_local_nav
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .disarm();
            return Err(error);
        }
    };
    if let Ok(initial_scale) = window.scale_factor() {
        if initial_scale.is_finite() && initial_scale > 0.0 {
            app.state::<Shell>()
                .scale_factor_bits
                .store(initial_scale.to_bits(), Ordering::Relaxed);
        }
    }
    let event_handle = app.clone();
    let event_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
            if scale_factor.is_finite() && *scale_factor > 0.0 {
                event_handle
                    .state::<Shell>()
                    .scale_factor_bits
                    .store(scale_factor.to_bits(), Ordering::Relaxed);
            }
        }
        WindowEvent::Resized(size) => {
            let maximized = event_window.is_maximized().unwrap_or(false);
            let shell = event_handle.state::<Shell>();
            let mut stored = shell.window_bounds.lock().unwrap_or_else(|e| e.into_inner());
            let mut next = *stored;
            next.maximized = maximized;
            if !maximized && size.width > 0 && size.height > 0 {
                let scale = f64::from_bits(shell.scale_factor_bits.load(Ordering::Relaxed));
                if scale.is_finite() && scale > 0.0 {
                    let logical = sanitize_window_bounds(WindowBounds {
                        width: (size.width as f64) / scale,
                        height: (size.height as f64) / scale,
                        maximized: false,
                    });
                    next.width = logical.width;
                    next.height = logical.height;
                }
            }
            if bounds_changed(*stored, next) {
                *stored = next;
                shell.window_bounds_dirty.store(true, Ordering::Release);
            }
        }
        WindowEvent::CloseRequested { .. } => {
            flush_window_bounds(&event_handle);
        }
        _ => {}
    });
    #[cfg(windows)]
    {
        // Windows 11's Mica backdrop behind the app's own pages; older
        // Windows keeps the plain window colour.
        let _ = window_vibrancy::apply_mica(&window, None);
    }
    Ok(window)
}

fn check_for_updates(app: AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    use tauri_plugin_updater::UpdaterExt;
    tauri::async_runtime::spawn(async move {
        // Delay the update check so initial launch CPU, memory, and network go
        // straight to opening Hivra.
        tokio::time::sleep(Duration::from_secs(15)).await;
        let Ok(updater) = app.updater() else { return };
        let Ok(Some(update)) = updater.check().await else { return };
        let version = update.version.clone();
        let handle = app.clone();
        app.dialog()
            .message(format!("Hivra {version} is ready. Restart now to update?"))
            .title("Update Hivra")
            .buttons(MessageDialogButtons::OkCancelCustom("Restart now".into(), "Later".into()))
            .show(move |restart| {
                if !restart {
                    return;
                }
                tauri::async_runtime::spawn(async move {
                    if update.download_and_install(|_, _| {}, || {}).await.is_ok() {
                        handle.restart();
                    }
                });
            });
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[tauri::command]
fn host_mode_status(host: State<'_, Arc<host_mode::HostModeManager>>) -> host_mode::HostModeStatus {
    host.status()
}

#[tauri::command]
async fn host_mode_enable(
    host: State<'_, Arc<host_mode::HostModeManager>>,
    name: Option<String>,
    lid_closed: Option<bool>,
    settings: Option<host_mode::HostSettingsPatch>,
) -> Result<host_mode::HostModeStatus, String> {
    let manager = Arc::clone(&*host);
    let lid_closed = lid_closed
        .or_else(|| settings.as_ref().and_then(|s| s.lid_closed_awake))
        .unwrap_or_else(|| manager.status().settings.lid_closed_awake);
    tokio::task::spawn_blocking(move || {
        if let Some(next_settings) = settings {
            let _ = manager.merge_settings(next_settings);
        }
        manager.enable(name, lid_closed)
    })
    .await
    .map_err(|e| format!("Host Mode worker failed: {e}"))?
}

#[tauri::command]
async fn host_mode_disable(
    host: State<'_, Arc<host_mode::HostModeManager>>,
) -> Result<host_mode::HostModeStatus, String> {
    let manager = Arc::clone(&*host);
    tokio::task::spawn_blocking(move || manager.disable())
        .await
        .map_err(|e| format!("Host Mode worker failed: {e}"))
}

#[tauri::command]
fn host_mode_update_settings(
    host: State<'_, Arc<host_mode::HostModeManager>>,
    settings: host_mode::HostSettingsPatch,
) -> host_mode::HostModeStatus {
    host.merge_settings(settings)
}

#[tauri::command]
async fn run_unified_agent_setup(
    tier: String,
    include_mcp: bool,
    accept_memory_consent: bool,
) -> Result<serde_json::Value, String> {
    let args = host_mode::build_unified_setup_args(&tier, include_mcp, accept_memory_consent)?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Setup task failed: {e}"))?
}

#[tauri::command]
async fn get_unified_mesh_roster() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(host_mode::read_unified_mesh_roster_fast)
        .await
        .map_err(|e| format!("Roster task failed: {e}"))
}

#[tauri::command]
async fn trigger_agent_move(
    direction: String,
    mode: String,
    computer_id: Option<String>,
    workspace_path: Option<String>,
) -> Result<serde_json::Value, String> {
    let args = host_mode::build_agent_move_args(
        &direction,
        &mode,
        computer_id.as_deref(),
        workspace_path.as_deref(),
    )?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Move task failed: {e}"))?
}

#[tauri::command]
async fn send_mesh_peer_message(
    to_peer_id: String,
    body: String,
) -> Result<serde_json::Value, String> {
    let args = host_mode::build_peer_send_args(&to_peer_id, &body)?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Peer message task failed: {e}"))?
}

#[tauri::command]
async fn broadcast_mesh_peer_message(body: String) -> Result<serde_json::Value, String> {
    let args = host_mode::build_peer_broadcast_args(&body)?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Broadcast task failed: {e}"))?
}

#[tauri::command]
async fn get_cli_and_features_status() -> Result<host_mode::CliInstallStatus, String> {
    tauri::async_runtime::spawn_blocking(host_mode::detect_cli_install_status)
        .await
        .map_err(|e| format!("CLI status task failed: {e}"))
}

#[tauri::command]
async fn install_hivra_cli() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(host_mode::install_hivra_cli_one_click)
        .await
        .map_err(|e| format!("CLI install task failed: {e}"))
}

fn apply_host_mode_toggle<E, D>(
    enabled: bool,
    enable_fn: E,
    disable_fn: D,
) -> Result<(), String>
where
    E: FnOnce() -> Result<host_mode::HostModeStatus, String>,
    D: FnOnce() -> host_mode::HostModeStatus,
{
    if enabled {
        enable_fn()?;
    } else {
        let _ = disable_fn();
    }
    Ok(())
}

#[tauri::command]
async fn set_feature_flag(
    host: State<'_, Arc<host_mode::HostModeManager>>,
    feature: String,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    let canonical = host_mode::validate_feature_id(&feature)?;
    if canonical == "host-mode" {
        let manager = Arc::clone(&*host);
        tokio::task::spawn_blocking(move || {
            apply_host_mode_toggle(
                enabled,
                || manager.enable(None, manager.status().settings.lid_closed_awake),
                || manager.disable(),
            )
        })
        .await
        .map_err(|e| format!("Host Mode worker failed: {e}"))??;
    }

    let args = host_mode::build_feature_toggle_args(canonical, enabled)?;
    let cli_res = tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .ok()
        .and_then(|r| r.ok())
        .filter(|val| val.get("ok") != Some(&serde_json::Value::Bool(false)));

    if let Some(res) = cli_res {
        let status = tauri::async_runtime::spawn_blocking(host_mode::detect_cli_install_status)
            .await
            .map_err(|e| format!("CLI status probe failed: {e}"))?;
        return Ok(serde_json::json!({
            "ok": true,
            "feature": canonical,
            "enabled": enabled,
            "appliedVia": "cli",
            "result": res,
            "status": status,
        }));
    }

    let canonical_owned = canonical.to_string();
    let status = tauri::async_runtime::spawn_blocking(move || -> Result<host_mode::CliInstallStatus, String> {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(std::path::PathBuf::from)
            .ok_or_else(|| "Could not determine user home directory".to_string())?;
        let mut flags = host_mode::read_feature_flags_at(&home);
        host_mode::set_feature_flag_in_struct(&mut flags, &canonical_owned, enabled)?;
        host_mode::write_feature_flags_at(&home, &flags)?;
        Ok(host_mode::detect_cli_install_status())
    })
    .await
    .map_err(|e| format!("Feature flag update task failed: {e}"))??;

    Ok(serde_json::json!({
        "ok": true,
        "feature": canonical,
        "enabled": enabled,
        "appliedVia": "local-config",
        "status": status,
    }))
}

#[tauri::command]
async fn run_hivra_doctor() -> Result<serde_json::Value, String> {
    let args = vec!["doctor".to_string(), "--json".to_string()];
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Doctor task failed: {e}"))?
}

#[tauri::command]
async fn set_mesh_autostart(enabled: bool) -> Result<serde_json::Value, String> {
    let args = host_mode::build_mesh_autostart_args(enabled);
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Autostart task failed: {e}"))?
}

#[tauri::command]
async fn set_peer_alias(alias: String, peer_id: String) -> Result<serde_json::Value, String> {
    let args = host_mode::build_peer_alias_args(&alias, &peer_id)?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Alias task failed: {e}"))?
}

#[tauri::command]
async fn generate_agent_invite(agent: String, label: Option<String>) -> Result<serde_json::Value, String> {
    let args = host_mode::build_agent_invite_args(&agent, label.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Invite task failed: {e}"))?
}

#[tauri::command]
async fn get_memory_engine_status() -> Result<serde_json::Value, String> {
    let args = vec!["mem".to_string(), "status".to_string(), "--json".to_string()];
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Memory status task failed: {e}"))?
}

#[tauri::command]
async fn enable_cloud_memory_sync(already_enrolled: Option<bool>) -> Result<serde_json::Value, String> {
    let args = host_mode::build_cloud_memory_sync_args(already_enrolled.unwrap_or(false));
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Cloud memory sync task failed: {e}"))?
}

#[tauri::command]
async fn manage_local_gbrain(
    action: String,
    postgres: Option<bool>,
    dry_run: Option<bool>,
) -> Result<serde_json::Value, String> {
    let args = host_mode::build_local_gbrain_args(
        &action,
        postgres.unwrap_or(false),
        dry_run.unwrap_or(false),
    )?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Local gbrain task failed: {e}"))?
}

#[tauri::command]
async fn create_memory_checkpoint(
    goal: Option<String>,
    verified: Option<String>,
) -> Result<serde_json::Value, String> {
    let args = host_mode::build_checkpoint_args(goal.as_deref(), verified.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Checkpoint task failed: {e}"))?
}

#[tauri::command]
async fn scan_local_memories(
    sources: Option<Vec<String>>,
    include_transcripts: Option<bool>,
    custom_path: Option<String>,
    max_pages: Option<u32>,
) -> Result<serde_json::Value, String> {
    let args = host_mode::prepare_memory_backfill_args(
        sources.as_deref(),
        include_transcripts.unwrap_or(false),
        custom_path.as_deref(),
        true,
        max_pages,
    )?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Memory scan task failed: {e}"))?
}

#[tauri::command]
async fn import_local_memories(
    sources: Option<Vec<String>>,
    include_transcripts: Option<bool>,
    custom_path: Option<String>,
    max_pages: Option<u32>,
) -> Result<serde_json::Value, String> {
    let args = host_mode::prepare_memory_backfill_args(
        sources.as_deref(),
        include_transcripts.unwrap_or(false),
        custom_path.as_deref(),
        false,
        max_pages,
    )?;
    tauri::async_runtime::spawn_blocking(move || host_mode::run_hivra_cli_json(&args))
        .await
        .map_err(|e| format!("Memory import task failed: {e}"))?
}

#[tauri::command]
async fn discover_lan_hosts(timeout_ms: Option<u64>) -> Vec<host_mode::DiscoveredLanHost> {
    let timeout = timeout_ms.unwrap_or(1500);
    tokio::task::spawn_blocking(move || {
        host_mode::discover_lan_hosts_on(
            timeout,
            host_mode::DEFAULT_DISCOVERY_PORT,
            &[host_mode::HIVRA_MULTICAST_ADDR, "255.255.255.255", "127.0.0.1"],
        )
    })
    .await
    .unwrap_or_default()
}

pub fn run() {
    let mut builder = tauri::Builder::default()
        // First, so a second launch (a hivra:// link) goes to the running app.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show(app)))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init());

    // Updates only in builds that carry the public key update files are signed with.
    let updates = option_env!("HIVRA_UPDATER_PUBKEY").filter(|key| !key.trim().is_empty());
    if let Some(key) = updates {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().pubkey(key).build());
    }

    let (probe_tx, probe_rx) = watch::channel(ProbeState::Pending);

    builder
        .manage(Shell {
            connection: connection(),
            http: OnceLock::new(),
            probe_tx,
            probe_rx,
            cached_supported: AtomicU8::new(CACHED_PROBE_UNKNOWN),
            has_loaded_remote: AtomicBool::new(false),
            has_loaded_dashboard: AtomicBool::new(false),
            public_route_bounces: AtomicU8::new(0),
            last_public_bounce_secs: AtomicU64::new(0),
            last_external_open: Mutex::new(ExternalOpenLimiter::default()),
            pending_local_nav: Mutex::new(PendingLocalNav::default()),
            window_bounds: Mutex::new(WindowBounds::default()),
            window_bounds_dirty: AtomicBool::new(false),
            scale_factor_bits: AtomicU64::new(1.0_f64.to_bits()),
            embedded: AtomicBool::new(false),
            pending: Mutex::new(None),
        })
        .manage(Arc::new(host_mode::HostModeManager::new()))
        .invoke_handler(tauri::generate_handler![
            open_hivra,
            begin_sign_in,
            reopen_browser,
            cancel_sign_in,
            use_embedded_sign_in,
            host_mode_status,
            host_mode_enable,
            host_mode_disable,
            host_mode_update_settings,
            discover_lan_hosts,
            run_unified_agent_setup,
            get_unified_mesh_roster,
            trigger_agent_move,
            send_mesh_peer_message,
            broadcast_mesh_peer_message,
            get_cli_and_features_status,
            install_hivra_cli,
            set_feature_flag,
            run_hivra_doctor,
            set_mesh_autostart,
            set_peer_alias,
            generate_agent_invite,
            get_memory_engine_status,
            enable_cloud_memory_sync,
            manage_local_gbrain,
            create_memory_checkpoint,
            scan_local_memories,
            import_local_memories
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let links = handle.clone();
            handle.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    handle_link(&links, &url);
                }
            });
            // Create the window immediately, and run OS protocol registration +
            // the browser sign-in capability probe in parallel so first paint is
            // never blocked on xdg-mime or a network round-trip.
            build_window(&handle)?;
            if let Ok(Some(startup_urls)) = handle.deep_link().get_current() {
                for url in startup_urls {
                    handle_link(&handle, &url);
                }
            }
            let probe_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let cache_handle = probe_handle.clone();
                let conn = probe_handle.state::<Shell>().connection.clone();
                if let Ok(Some(cached)) =
                    tokio::task::spawn_blocking(move || load_cached_probe(&cache_handle, &conn)).await
                {
                    probe_handle.state::<Shell>().set_cached_supported(cached);
                }
                let probe_state = run_probe(probe_handle.clone()).await;
                let on_host_mode = probe_handle
                    .get_webview_window("main")
                    .and_then(|w| w.url().ok())
                    .map(|u| u.path().ends_with("host-mode.html"))
                    .unwrap_or(false);
                if probe_state == ProbeState::Unreachable
                    && !on_host_mode
                    && !probe_handle.state::<Shell>().has_loaded_remote.load(Ordering::Acquire)
                {
                    navigate(&probe_handle, local_page("index.html?offline=1"));
                }
            });
            #[cfg(any(windows, target_os = "linux"))]
            {
                let reg_handle = handle.clone();
                std::thread::spawn(move || {
                    #[cfg(target_os = "linux")]
                    if is_linux_handler_registered(&reg_handle) {
                        return;
                    }
                    if let Err(error) = reg_handle.deep_link().register("hivra") {
                        eprintln!("hivra: couldn't register the hivra:// browser handoff: {error}");
                    }
                    #[cfg(target_os = "linux")]
                    if let Err(error) = repair_linux_handler_exec(&reg_handle) {
                        eprintln!("hivra: couldn't repair the hivra:// browser handoff: {error}");
                    }
                });
            }
            if updates.is_some() {
                check_for_updates(handle.clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Hivra")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                flush_window_bounds(app);
                app.state::<Arc<host_mode::HostModeManager>>().shutdown();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_client_builds_cleanly_with_ring_provider() {
        assert!(try_build_http_client().is_ok());
    }

    #[test]
    fn user_agent_carries_the_desktop_token_and_version() {
        assert!(USER_AGENT.contains(concat!("HivraDesktop/", env!("CARGO_PKG_VERSION"))));
        #[cfg(windows)]
        assert!(USER_AGENT.contains("Windows NT"));
        #[cfg(target_os = "macos")]
        assert!(USER_AGENT.contains("Macintosh"));
        #[cfg(target_os = "linux")]
        assert!(!USER_AGENT.contains("Windows NT"));
    }

    #[test]
    fn desktop_init_script_disables_software_blur_only_on_linux() {
        let origin = "https://canary.hermesos.cloud";
        let linux = desktop_init_script("linux", origin);
        assert!(linux.contains("hivra-linux-perf"));
        assert!(linux.contains("--hg-glass-blur:0px"));
        assert!(linux.contains("backdrop-filter:none!important"));
        assert!(linux.contains(origin));
        assert!(linux.contains("__hivraNavBound"));
        assert!(linux.contains("__hivraRouteGuardBound"));
        assert!(linux.contains("data-hivra-terminal"));

        for other in ["windows", "macos"] {
            let script = desktop_init_script(other, origin);
            assert!(script.contains(other));
            assert!(script.contains(origin));
            assert!(script.contains("__hivraNavBound"));
            assert!(script.contains("__hivraRouteGuardBound"));
            assert!(!script.contains("hivra-linux-perf"));
            assert!(!script.contains("--hg-glass-blur:0px"));
        }
    }

    #[test]
    fn window_bounds_dirty_check_ignores_subpixel_noise_and_detects_real_changes() {
        let base = WindowBounds { width: 1280.0, height: 820.0, maximized: false };
        assert!(!bounds_changed(base, base));
        assert!(!bounds_changed(base, WindowBounds { width: 1280.4, height: 820.2, maximized: false }));
        assert!(bounds_changed(base, WindowBounds { width: 1400.0, height: 820.0, maximized: false }));
        assert!(bounds_changed(base, WindowBounds { width: 1280.0, height: 820.0, maximized: true }));
    }

    #[test]
    fn window_background_color_matches_dark_and_light_theme() {
        assert_eq!(window_background_color(true), tauri::window::Color(23, 23, 23, 255));
        assert_eq!(window_background_color(false), tauri::window::Color(247, 247, 247, 255));
    }

    #[test]
    fn mimeapps_parser_detects_default_handler_and_ignores_other_sections() {
        let sample = r#"
# User defaults
[Added Associations]
x-scheme-handler/hivra=other.desktop;

[Default Applications]
x-scheme-handler/http=firefox.desktop
x-scheme-handler/hivra=hivra-desktop-handler.desktop;backup.desktop;
"#;
        assert!(mimeapps_has_default_handler(sample, "x-scheme-handler/hivra", "hivra-desktop-handler.desktop"));
        assert!(!mimeapps_has_default_handler(sample, "x-scheme-handler/hivra", "backup.desktop"));
        assert!(!mimeapps_has_default_handler(sample, "x-scheme-handler/hivra", "other.desktop"));
        assert!(!mimeapps_has_default_handler("[Added Associations]
x-scheme-handler/hivra=hivra-desktop-handler.desktop;
", "x-scheme-handler/hivra", "hivra-desktop-handler.desktop"));
    }

    #[test]
    fn linux_dark_preference_detects_env_and_gtk_ini() {
        assert!(parse_linux_dark_preference(Some("Adwaita:dark"), None));
        assert!(parse_linux_dark_preference(Some("Yaru-DARK"), None));
        assert!(!parse_linux_dark_preference(Some("Adwaita"), None));
        assert!(parse_linux_dark_preference(
            None,
            Some("[Settings]\ngtk-application-prefer-dark-theme=1\n")
        ));
        assert!(parse_linux_dark_preference(
            None,
            Some("[Settings]\ngtk-application-prefer-dark-theme = true\n")
        ));
        assert!(!parse_linux_dark_preference(
            None,
            Some("[Settings]\ngtk-application-prefer-dark-theme=0\n")
        ));
    }

    #[test]
    fn session_ticket_envelope_parses_nested_ticket() {
        let env: SessionTicketEnvelope =
            serde_json::from_str(r#"{"success":true,"data":{"ticket":"tkt_123"}}"#).unwrap();
        assert_eq!(env.into_ticket().as_deref(), Some("tkt_123"));

        let empty: SessionTicketEnvelope =
            serde_json::from_str(r#"{"success":true,"data":{"ticket":""}}"#).unwrap();
        assert_eq!(empty.into_ticket(), None);
    }

    #[test]
    fn exchange_request_serializes_code_and_verifier() {
        let json = serde_json::to_string(&ExchangeRequest { code: "c1", verifier: "v1" }).unwrap();
        assert_eq!(json, r#"{"code":"c1","verifier":"v1"}"#);
    }

    #[test]
    fn probe_cache_round_trips_and_enforces_origin_and_ttl() {
        let origin = "https://hivra.cloud:443";
        let serialized = serialize_cached_probe(origin, true, 1_000).expect("serialize");
        assert_eq!(parse_cached_probe(&serialized, origin, 1_500), Some(true));
        assert_eq!(parse_cached_probe(&serialized, "https://canary.hermesos.cloud:443", 1_500), None);
        assert_eq!(parse_cached_probe(&serialized, origin, 1_000 + PROBE_CACHE_TTL_SECS), Some(true));
        assert_eq!(parse_cached_probe(&serialized, origin, 1_000 + PROBE_CACHE_TTL_SECS + 1), None);
        assert_eq!(parse_cached_probe("not-json", origin, 1_500), None);
    }

    #[test]
    fn platform_names_the_supported_desktop_os() {
        #[cfg(windows)]
        assert_eq!(platform(), "windows");
        #[cfg(target_os = "linux")]
        assert_eq!(platform(), "linux");
    }

    #[test]
    fn a_stale_callback_does_not_consume_the_current_sign_in() {
        let current = sign_in::Request { verifier: "verifier".into(), state: "current".into() };
        let mut pending = Some((current.clone(), sign_in::Intent::SignIn));

        assert_eq!(take_matching_pending(&mut pending, "stale"), None);
        assert_eq!(pending, Some((current.clone(), sign_in::Intent::SignIn)));
        assert_eq!(
            take_matching_pending(&mut pending, "current"),
            Some((current, sign_in::Intent::SignIn))
        );
        assert_eq!(pending, None);
    }

    #[test]
    fn simple_desktop_exec_paths_are_made_xdg_open_compatible() {
        let exec = "/home/ubuntu/Applications/Hivra_0.1.0_amd64.AppImage";
        let contents = format!("[Desktop Entry]\nExec=\"{exec}\" %u\nTerminal=false\n");
        assert_eq!(
            repair_desktop_entry(&contents, exec),
            Some(format!("[Desktop Entry]\nExec={exec} %u\nTerminal=false\n"))
        );
    }

    #[test]
    fn desktop_mime_type_lists_are_given_their_required_terminator() {
        let exec = "/opt/hivra/hivra-desktop";
        let contents = "[Desktop Entry]\nMimeType=x-scheme-handler/hivra\n";
        assert_eq!(
            repair_desktop_entry(contents, exec),
            Some("[Desktop Entry]\nMimeType=x-scheme-handler/hivra;\n".to_string())
        );
    }

    #[test]
    fn rewritten_desktop_exec_keys_are_repaired_again() {
        let exec = "/opt/hivra/hivra-desktop";
        let contents = format!("[Desktop Entry]\nExec = \"{exec}\" %u\n");
        assert_eq!(repair_desktop_entry(&contents, exec), Some(format!("[Desktop Entry]\nExec={exec} %u\n")));
    }

    #[test]
    fn unusual_desktop_exec_paths_still_get_valid_mime_type_lists() {
        let exec = "/tmp/Hivra with spaces.AppImage";
        let contents = format!("Exec=\"{exec}\" %u\nMimeType=x-scheme-handler/hivra\n");
        assert_eq!(
            repair_desktop_entry(&contents, exec),
            Some(format!("Exec=\"{exec}\" %u\nMimeType=x-scheme-handler/hivra;\n"))
        );
    }

    #[test]
    fn unusual_desktop_exec_paths_keep_spec_compliant_quoting() {
        for exec in ["/tmp/Hivra with spaces.AppImage", "/tmp/Hivra%100.AppImage", "/tmp/Hivra\\path.AppImage", "/tmp/Hivra\"quoted\".AppImage"] {
            let contents = format!("Exec=\"{exec}\" %u");
            assert_eq!(repair_desktop_entry(&contents, exec), None);
        }
    }

    #[test]
    fn new_window_routes_same_origin_external_and_popups_safely() {
        let connection = Url::parse("https://hivra.cloud/dashboard").unwrap();

        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud/dashboard/agent/123").unwrap(), &connection),
            NewWindowAction::NavigateMain
        );
        // Root `/` and `about:blank` are denied in new-window requests so unmanaged popups
        // and root marketing fallbacks cannot bypass the hard route boundary.
        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud/").unwrap(), &connection),
            NewWindowAction::Deny
        );
        assert_eq!(
            new_window_action(&Url::parse("about:blank").unwrap(), &connection),
            NewWindowAction::Deny
        );
        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud/pricing").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud/setup").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud/docs/getting-started").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud:8443/foo").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
        assert_eq!(
            new_window_action(&Url::parse("https://github.com/hivra-cloud/hivra").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
        assert_eq!(
            new_window_action(&Url::parse("http://example.com").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
        for blocked in [
            "about:blank",
            "tauri://localhost/host-mode.html",
            "http://tauri.localhost/host-mode.html",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,hi",
            "hivra://auth/callback?code=a&state=b",
            "https://x@hivra.cloud/pricing",
            "https://:p@hivra.cloud/dashboard",
            "https://hivra.cloud/%5Cpricing",
            "https://hivra.cloud/dashboard/%2f..%2fpricing",
            "https://user:pass@evil.example/",
        ] {
            assert_eq!(
                new_window_action(&Url::parse(blocked).unwrap(), &connection),
                NewWindowAction::Deny,
                "expected {blocked} to be denied"
            );
        }
        assert_eq!(
            new_window_action(&Url::parse("https://hivra.cloud./pricing").unwrap(), &connection),
            NewWindowAction::OpenExternalBrowser
        );
    }

    #[test]
    fn reopen_url_preserves_the_active_sign_in_attempt() {
        let connection = Url::parse("https://hivra.cloud/dashboard").unwrap();
        let request = sign_in::Request {
            verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".into(),
            state: "active_state_123".into(),
        };
        let pending = Some((request.clone(), sign_in::Intent::SignIn));

        let url = reopen_url(&pending, &connection).expect("reopen url");
        assert_eq!(url, request.browser_url(&connection, sign_in::Intent::SignIn).unwrap());
        assert_eq!(reopen_url(&None, &connection), None);
    }

    #[test]
    fn sign_in_interception_waits_for_pending_probe_and_respects_embedded_override() {
        assert_eq!(decide_sign_in_interception(ProbeState::Ready(true), false), SignInRouteAction::RedirectWelcome);
        assert_eq!(decide_sign_in_interception(ProbeState::Pending, false), SignInRouteAction::WaitForProbe);
        assert_eq!(decide_sign_in_interception(ProbeState::Ready(false), false), SignInRouteAction::Allow);
        assert_eq!(decide_sign_in_interception(ProbeState::Unreachable, false), SignInRouteAction::Allow);
        assert_eq!(decide_sign_in_interception(ProbeState::Ready(true), true), SignInRouteAction::Allow);
        assert_eq!(decide_sign_in_interception(ProbeState::Pending, true), SignInRouteAction::Allow);
    }

    #[test]
    fn desktop_entry_readiness_detects_matching_and_stale_handlers() {
        let exec = "/opt/hivra/hivra-desktop";
        let ready = format!("[Desktop Entry]\nExec={exec} %u\nMimeType=x-scheme-handler/hivra;\n");
        assert!(is_desktop_entry_ready(&ready, exec));

        let quoted = format!("[Desktop Entry]\nExec=\"{exec}\" %u\nMimeType=x-scheme-handler/hivra;\n");
        assert!(!is_desktop_entry_ready(&quoted, exec));

        let other_exec = "[Desktop Entry]\nExec=/old/hivra-desktop %u\nMimeType=x-scheme-handler/hivra;\n";
        assert!(!is_desktop_entry_ready(other_exec, exec));

        let missing_semi = format!("[Desktop Entry]\nExec={exec} %u\nMimeType=x-scheme-handler/hivra\n");
        assert!(!is_desktop_entry_ready(&missing_semi, exec));
    }

    #[test]
    fn window_bounds_sanitization_clamps_invalid_and_extreme_sizes() {
        assert_eq!(
            sanitize_window_bounds(WindowBounds { width: f64::NAN, height: f64::INFINITY, maximized: true }),
            WindowBounds { width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT, maximized: true }
        );
        assert_eq!(
            sanitize_window_bounds(WindowBounds { width: 100.0, height: 200.0, maximized: false }),
            WindowBounds { width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT, maximized: false }
        );
        assert_eq!(
            sanitize_window_bounds(WindowBounds { width: 99999.0, height: 1440.0, maximized: false }),
            WindowBounds { width: MAX_WINDOW_DIMENSION, height: 1440.0, maximized: false }
        );
    }

    #[test]
    fn embedded_mode_resets_only_on_post_auth_workspace_routes_of_the_same_origin() {
        let connection = Url::parse("https://hivra.cloud/dashboard").unwrap();
        assert!(should_reset_embedded(&Url::parse("https://hivra.cloud/dashboard").unwrap(), &connection));
        assert!(should_reset_embedded(&Url::parse("https://hivra.cloud/dashboard/agent/123").unwrap(), &connection));
        assert!(should_reset_embedded(&Url::parse("https://hivra.cloud/desktop/finish?ticket=1").unwrap(), &connection));
        assert!(should_reset_embedded(&Url::parse("https://hivra.cloud/wake/123").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/pricing").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/sign-in").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/sign-up/verify").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/get-started").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/login").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/auth/callback").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/api/auth/session").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/setup").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://hivra.cloud/offline").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://x@hivra.cloud/dashboard").unwrap(), &connection));
        assert!(!should_reset_embedded(&Url::parse("https://accounts.google.com/o/oauth2").unwrap(), &connection));
    }

    #[test]
    fn public_route_interception_enforces_hard_boundary_on_root_and_marketing_routes() {
        let connection = Url::parse("https://hivra.cloud/dashboard").unwrap();
        let root = Url::parse("https://hivra.cloud/").unwrap();
        let pricing = Url::parse("https://hivra.cloud/pricing").unwrap();
        let setup = Url::parse("https://hivra.cloud/setup").unwrap();
        let trailing_dot_pricing = Url::parse("https://hivra.cloud./pricing").unwrap();
        let dashboard = Url::parse("https://hivra.cloud/dashboard/drives").unwrap();
        let malformed = Url::parse("https://hivra.cloud/%5Cpricing").unwrap();
        let encoded_slash = Url::parse("https://hivra.cloud/dashboard/%2f..%2fpricing").unwrap();
        let credentialed = Url::parse("https://x@hivra.cloud/pricing").unwrap();

        // App routes stay allowed.
        assert_eq!(
            decide_public_route_action(&dashboard, &connection, true, 0, ProbeState::Ready(true), false),
            PublicRouteAction::Allow
        );

        // Navigation/redirect callbacks never spawn external browser tabs without a user click:
        // they bounce back into the workspace (or Welcome / SignIn), eliminating cold-start and
        // programmatic external-browser leaks.
        for public_url in [&pricing, &setup, &trailing_dot_pricing, &malformed, &encoded_slash, &credentialed] {
            assert_eq!(
                decide_public_route_action(public_url, &connection, true, 0, ProbeState::Ready(true), false),
                PublicRouteAction::RedirectDashboard,
                "expected dashboard bounce for {public_url}"
            );
            assert_eq!(
                decide_public_route_action(public_url, &connection, false, 0, ProbeState::Ready(true), false),
                PublicRouteAction::RedirectWelcome,
                "expected welcome redirect for {public_url}"
            );
            assert_eq!(
                decide_public_route_action(public_url, &connection, false, 0, ProbeState::Pending, false),
                PublicRouteAction::WaitForProbe,
                "expected wait-for-probe for {public_url}"
            );
        }

        // Root `/` while signed-in (first hop) bounces back to /dashboard.
        assert_eq!(
            decide_public_route_action(&root, &connection, true, 0, ProbeState::Ready(true), false),
            PublicRouteAction::RedirectDashboard
        );

        // Root `/` after a bounce or when signed out routes to native Welcome (or waits for probe / falls back to /sign-in).
        assert_eq!(
            decide_public_route_action(&root, &connection, true, 1, ProbeState::Ready(true), false),
            PublicRouteAction::RedirectWelcome
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 0, ProbeState::Ready(true), false),
            PublicRouteAction::RedirectWelcome
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 0, ProbeState::Pending, false),
            PublicRouteAction::WaitForProbe
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 0, ProbeState::Ready(false), false),
            PublicRouteAction::RedirectSignIn
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 0, ProbeState::Ready(true), true),
            PublicRouteAction::RedirectSignIn
        );

        // Bounce cap terminates `/` <-> `/sign-in` loops when embedded == true or probe == Ready(false).
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 1, ProbeState::Ready(false), false),
            PublicRouteAction::RedirectSignIn
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 2, ProbeState::Ready(false), false),
            PublicRouteAction::ShowOfflineFallback
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, false, 2, ProbeState::Ready(true), true),
            PublicRouteAction::ShowOfflineFallback
        );
        assert_eq!(
            decide_public_route_action(&root, &connection, true, 2, ProbeState::Ready(true), false),
            PublicRouteAction::ShowOfflineFallback
        );
    }

    #[test]
    fn on_navigation_scheme_and_local_origin_gate_blocks_remote_to_local_and_os_schemes() {
        let remote = Url::parse("https://hivra.cloud/dashboard").unwrap();
        let local_welcome = Url::parse("tauri://localhost/welcome.html").unwrap();
        let local_host_mode = Url::parse("tauri://localhost/host-mode.html").unwrap();
        let win_host_mode = Url::parse("http://tauri.localhost/host-mode.html").unwrap();

        // Remote pages can never navigate into privileged local Tauri pages (including trailing-dot host variants).
        assert!(!is_navigation_scheme_and_origin_allowed(&local_host_mode, Some(&remote), None));
        assert!(!is_navigation_scheme_and_origin_allowed(&win_host_mode, Some(&remote), None));
        assert!(!is_navigation_scheme_and_origin_allowed(
            &Url::parse("http://tauri.localhost./host-mode.html").unwrap(),
            Some(&remote),
            None
        ));
        assert!(!is_navigation_scheme_and_origin_allowed(
            &Url::parse("tauri://localhost./host-mode.html").unwrap(),
            Some(&remote),
            None
        ));
        // Initial cold-start index.html load is allowed when primed in build_window, even with current_url == None or about:blank.
        let startup_index = local_page("index.html");
        assert!(is_navigation_scheme_and_origin_allowed(
            &startup_index,
            None,
            Some(startup_index.as_str())
        ));
        assert!(is_navigation_scheme_and_origin_allowed(
            &startup_index,
            Some(&Url::parse("about:blank").unwrap()),
            Some(startup_index.as_str())
        ));
        // Local pages and Rust-initiated navigate() calls to local pages are allowed.
        assert!(is_navigation_scheme_and_origin_allowed(&local_host_mode, Some(&local_welcome), None));
        assert!(is_navigation_scheme_and_origin_allowed(
            &local_welcome,
            Some(&remote),
            Some(local_welcome.as_str())
        ));
        assert!(is_navigation_scheme_and_origin_allowed(
            &win_host_mode,
            Some(&remote),
            Some(win_host_mode.as_str())
        ));
        // Wrong pending token does not authorize another local page.
        assert!(!is_navigation_scheme_and_origin_allowed(
            &local_host_mode,
            Some(&remote),
            Some(local_welcome.as_str())
        ));
        // Non-HTTP(S) schemes and credentialed HTTP(S) URLs are always denied.
        for blocked in [
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "javascript:alert(1)",
            "smb://nas/share",
            "ms-msdt:/id",
            "https://user:pass@hivra.cloud/dashboard",
            "http://user@tauri.localhost/host-mode.html",
        ] {
            assert!(
                !is_navigation_scheme_and_origin_allowed(&Url::parse(blocked).unwrap(), Some(&remote), None),
                "expected {blocked} to be blocked"
            );
        }
        assert!(is_navigation_scheme_and_origin_allowed(&remote, Some(&remote), None));
        assert!(is_navigation_scheme_and_origin_allowed(&Url::parse("about:blank").unwrap(), Some(&remote), None));

        // Strict same-origin rejects trailing-dot and credentialed URLs for trust predicates.
        let connection = Url::parse("https://hivra.cloud/dashboard").unwrap();
        assert!(is_strict_same_origin(&remote, &connection));
        assert!(!is_strict_same_origin(&Url::parse("https://hivra.cloud./dashboard").unwrap(), &connection));
        assert!(!is_strict_same_origin(&Url::parse("https://x@hivra.cloud/dashboard").unwrap(), &connection));
    }

    #[test]
    fn bounce_cooldown_external_rate_limit_and_stale_probe_guards_hold() {
        let connection = Url::parse("https://hivra.cloud/dashboard").unwrap();

        // Bounce counter does not reset until dwell cooldown passes, and is evaluated before deciding.
        assert!(should_reset_public_route_bounces(0, 100));
        assert!(!should_reset_public_route_bounces(100, 105));
        assert!(!should_reset_public_route_bounces(100, 109));
        assert!(should_reset_public_route_bounces(100, 110));

        let bounces = AtomicU8::new(1);
        let last_bounce = AtomicU64::new(100);
        // Within cooldown (<10s), stale bounce=1 stays active and escalates instead of looping RedirectDashboard.
        assert_eq!(effective_public_route_bounces(&bounces, &last_bounce, 105), 1);
        assert_eq!(
            decide_public_route_action(
                &Url::parse("https://hivra.cloud/").unwrap(),
                &connection,
                true,
                effective_public_route_bounces(&bounces, &last_bounce, 105),
                ProbeState::Ready(true),
                false,
            ),
            PublicRouteAction::RedirectWelcome
        );
        // After cooldown (>=10s) with no intervening full on_page_load, bounce resets to 0 before deciding.
        assert_eq!(effective_public_route_bounces(&bounces, &last_bounce, 115), 0);
        assert_eq!(bounces.load(Ordering::Acquire), 0);
        assert_eq!(
            decide_public_route_action(
                &Url::parse("https://hivra.cloud/").unwrap(),
                &connection,
                true,
                effective_public_route_bounces(&bounces, &last_bounce, 115),
                ProbeState::Ready(true),
                false,
            ),
            PublicRouteAction::RedirectDashboard
        );

        // PendingLocalNav survives an interleaved outgoing remote PageLoadEvent::Finished,
        // consumes one-shot on matching local on_navigation, rejects replays/wrong targets/expiry,
        // and disarms on remote navigate() or when its own local page finishes loading.
        let mut pending = PendingLocalNav::default();
        let welcome = Url::parse("tauri://localhost/welcome.html").unwrap();
        let host_mode = Url::parse("tauri://localhost/host-mode.html").unwrap();
        let remote_dash = Url::parse("https://hivra.cloud/dashboard").unwrap();
        pending.arm(&welcome, 10_000);
        pending.on_page_load_finished(&remote_dash, 10_050);
        // Wrong local target must be denied without consuming the armed welcome token.
        assert_eq!(pending.try_consume(&host_mode, 10_060), None);
        // Matching local navigation succeeds and consumes one-shot.
        let consumed = pending.try_consume(&welcome, 10_070);
        assert_eq!(consumed.as_deref(), Some(welcome.as_str()));
        assert!(is_navigation_scheme_and_origin_allowed(
            &welcome,
            Some(&remote_dash),
            consumed.as_deref()
        ));
        // Replay is denied after consumption.
        assert_eq!(pending.try_consume(&welcome, 10_080), None);
        // Remote navigate() immediately disarms an armed local token.
        pending.arm(&welcome, 20_000);
        pending.arm(&remote_dash, 20_010);
        assert_eq!(pending.try_consume(&welcome, 20_020), None);
        // Local target finishing its own PageLoadEvent::Finished disarms the token (cold-start backend case).
        pending.arm(&welcome, 30_000);
        pending.on_page_load_finished(&welcome, 30_100);
        assert_eq!(pending.try_consume(&welcome, 30_110), None);
        // TTL expiry disarms orphaned runtime tokens.
        pending.arm(&welcome, 40_000);
        assert_eq!(pending.try_consume(&welcome, 45_001), None);
        // Cold-start index.html armed via arm_startup survives slow >5s WebView startup,
        // still consumes one-shot, and disarm_if_matching preserves a newer concurrent token.
        let index = Url::parse("tauri://localhost/index.html").unwrap();
        pending.arm_startup(&index);
        assert_eq!(pending.try_consume(&index, 120_000).as_deref(), Some(index.as_str()));
        assert_eq!(pending.try_consume(&index, 120_001), None);
        pending.arm(&welcome, 50_000);
        pending.disarm_if_matching(&host_mode);
        assert_eq!(pending.try_consume(&welcome, 50_100).as_deref(), Some(welcome.as_str()));

        // External browser hand-off deduplicates same URL within 1500ms, guards distinct bursts within 250ms,
        // and enforces a sliding window cap (max 3 per 10s) against alternating-URL tab-bombing.
        let last_open = Mutex::new(ExternalOpenLimiter::default());
        assert!(try_claim_external_open_for_url(&last_open, "https://hivra.cloud/terms", 10_000));
        assert!(!try_claim_external_open_for_url(&last_open, "https://hivra.cloud/terms", 10_500));
        assert!(!try_claim_external_open_for_url(&last_open, "https://hivra.cloud/privacy", 10_100));
        assert!(try_claim_external_open_for_url(&last_open, "https://hivra.cloud/privacy", 10_400));
        assert!(!try_claim_external_open_for_url(&last_open, "https://hivra.cloud/privacy", 11_899));
        assert!(try_claim_external_open_for_url(&last_open, "https://hivra.cloud/privacy", 11_900));
        // 4th distinct URL within the 10s window is blocked even after >250ms.
        assert!(!try_claim_external_open_for_url(&last_open, "https://hivra.cloud/docs", 12_500));
        // Once the earliest entry ages out (>= 10_000ms), another open is permitted.
        assert!(try_claim_external_open_for_url(&last_open, "https://hivra.cloud/docs", 20_000));

        // Pending probe completion never overrides embedded sign-in, local Host Mode / Welcome, or an active Dashboard,
        // while a remote path ending in welcome.html cannot suppress probe redirection.
        assert!(!should_apply_pending_probe_navigation(
            Some(&Url::parse("https://hivra.cloud/sign-in").unwrap()),
            &connection,
            true
        ));
        assert!(!should_apply_pending_probe_navigation(
            Some(&Url::parse("tauri://localhost/host-mode.html").unwrap()),
            &connection,
            false
        ));
        assert!(!should_apply_pending_probe_navigation(
            Some(&Url::parse("tauri://localhost/welcome.html").unwrap()),
            &connection,
            false
        ));
        assert!(should_apply_pending_probe_navigation(
            Some(&Url::parse("https://hivra.cloud/sign-in/welcome.html").unwrap()),
            &connection,
            false
        ));
        assert!(!should_apply_pending_probe_navigation(
            Some(&Url::parse("https://hivra.cloud/dashboard/drives").unwrap()),
            &connection,
            false
        ));
        assert!(should_apply_pending_probe_navigation(
            Some(&Url::parse("https://hivra.cloud/sign-in").unwrap()),
            &connection,
            false
        ));
        assert!(should_apply_pending_probe_navigation(None, &connection, false));

        // Trailing-dot connection URLs canonicalize to the exact connection host.
        assert_eq!(
            canonicalize_trailing_dot_connection_url(
                &Url::parse("https://hivra.cloud./dashboard?tab=drives").unwrap(),
                &connection
            )
            .map(|u| u.to_string()),
            Some("https://hivra.cloud/dashboard?tab=drives".to_string())
        );
        assert_eq!(
            canonicalize_trailing_dot_connection_url(
                &Url::parse("https://hivra.cloud/dashboard").unwrap(),
                &connection
            ),
            None
        );

        // Init script patches History.prototype, blocks untrusted clicks BEFORE modifier/download bailouts,
        // collapses slashes, omits /setup, restricts SPA rollback to safe workspace routes, and uses
        // location.replace on auth & post-auth crossings (including /get-started/activate -> /dashboard).
        let script = desktop_init_script("linux", "https://hivra.cloud");
        assert!(script.contains("History.prototype"));
        assert!(script.contains("if(!e.isTrusted){e.preventDefault();e.stopImmediatePropagation();return;}"));
        let untrusted_pos = script.find("if(!e.isTrusted)").unwrap();
        let modifier_pos = script.find("e.button!==0||e.metaKey").unwrap();
        assert!(untrusted_pos < modifier_pos);
        assert!(script.contains("isSafeBack(fromPath)?o+fromHref:o+'/'"));
        assert!(script.contains("(!isAuth(fromPath)&&isAuth(cur))||(!isPostAuth(fromPath)&&isPostAuth(cur))"));
        assert!(script.contains("%(?:2f|2e|5c|25)"));
        assert!(!script.contains("'/setup'"));
        assert!(script.contains("prevHref"));
    }

    #[test]
    fn apply_host_mode_toggle_propagates_enable_errors() {
        let err = apply_host_mode_toggle(
            true,
            || Err("Could not bind LAN discovery socket: permission denied".to_string()),
            || unreachable!("disable should not run when enabling"),
        )
        .unwrap_err();
        assert!(err.contains("permission denied"));

        let ok = apply_host_mode_toggle(
            false,
            || unreachable!("enable should not run when disabling"),
            || host_mode::HostModeManager::new().status(),
        );
        assert!(ok.is_ok());
    }
}
