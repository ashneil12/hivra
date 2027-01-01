//! Signing in through the person's own browser.
//!
//! The same hand-off as the Mac app (apps/macos/HivraMac, `HivraBrowserSignIn`)
//! and the website (dashboard/src/lib/desktop/browser-sign-in.ts): open
//! `/desktop/sign-in` with the SHA-256 of a random verifier, receive
//! `hivra://auth/callback?code=…&state=…`, trade code + verifier for a
//! one-time ticket at `/api/desktop/session`, then open `/desktop/finish`.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};
use url::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    SignIn,
    SignUp,
}

impl Intent {
    pub fn parse(value: &str) -> Intent {
        if value == "sign-up" {
            Intent::SignUp
        } else {
            Intent::SignIn
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Intent::SignIn => "sign-in",
            Intent::SignUp => "sign-up",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request {
    pub verifier: String,
    pub state: String,
}

impl Request {
    pub fn new() -> Request {
        Request { verifier: random_base64url(32), state: random_base64url(24) }
    }

    pub fn challenge(&self) -> String {
        challenge_for(&self.verifier)
    }

    pub fn browser_url(&self, connection: &Url, intent: Intent) -> Option<Url> {
        let mut url = origin(connection)?;
        url.set_path("/desktop/sign-in");
        url.query_pairs_mut()
            .append_pair("challenge", &self.challenge())
            .append_pair("state", &self.state)
            .append_pair("intent", intent.as_str());
        Some(url)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Callback {
    pub code: String,
    pub state: String,
}

/// `hivra://auth/callback?code=…&state=…`, or None for any other address.
pub fn callback(url: &Url) -> Option<Callback> {
    if url.scheme() != "hivra" || url.host_str() != Some("auth") || url.path() != "/callback" {
        return None;
    }
    let mut code = None;
    let mut state = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" if !value.is_empty() => code = Some(value.into_owned()),
            "state" if !value.is_empty() => state = Some(value.into_owned()),
            _ => {}
        }
    }
    Some(Callback { code: code?, state: state? })
}

pub fn exchange_url(connection: &Url) -> Option<Url> {
    let mut url = origin(connection)?;
    url.set_path("/api/desktop/session");
    Some(url)
}

pub fn finish_url(connection: &Url, ticket: &str) -> Option<Url> {
    let mut url = origin(connection)?;
    url.set_path("/desktop/finish");
    url.query_pairs_mut().append_pair("ticket", ticket);
    Some(url)
}

/// `{"success":true,"data":{"ticket":"…"}}` → the ticket.
#[cfg(test)]
pub fn ticket_from_response(body: &serde_json::Value) -> Option<String> {
    let ticket = body.get("data")?.get("ticket")?.as_str()?;
    (!ticket.is_empty()).then(|| ticket.to_string())
}

/// Same-origin route prefixes that belong inside the desktop app shell.
/// Any other path on the connection origin (`/`, marketing, pricing, docs, legal, blog, etc.)
/// is public web content and must not render inside the desktop workspace window.
const DESKTOP_APP_ROUTE_PREFIXES: &[&str] = &[
    "/dashboard",
    "/desktop",
    "/sign-in",
    "/sign-up",
    "/login",
    "/auth",
    "/api",
    "/clerk-assets",
    "/get-started",
    "/checkout",
    "/wake",
    "/setup",
    "/enroll",
    "/offline",
];

fn normalize_host(host: &str) -> &str {
    host.trim_end_matches('.')
}

/// Whether a URL carries embedded userinfo (`user@host`, `user:pass@host`, `:@host`).
pub fn has_credentials(url: &Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return true;
    }
    if let Some(after_scheme) = url.as_str().split_once("://").map(|(_, rest)| rest) {
        let authority = after_scheme
            .split(['/', '?', '#'])
            .next()
            .unwrap_or("");
        if authority.contains('@') {
            return true;
        }
    }
    false
}

/// Compares scheme, trailing-dot-normalized ASCII hostname, and effective port.
pub fn matches_connection_host_and_port(left: &Url, right: &Url) -> bool {
    if left.scheme() != right.scheme() {
        return false;
    }
    let (Some(left_host), Some(right_host)) = (left.host_str(), right.host_str()) else {
        return false;
    };
    let lh = normalize_host(left_host);
    let rh = normalize_host(right_host);
    !lh.is_empty()
        && lh.eq_ignore_ascii_case(rh)
        && left.port_or_known_default() == right.port_or_known_default()
}

fn contains_disallowed_percent_escape(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i + 2 < bytes.len() {
        if bytes[i] == b'%' {
            let a = bytes[i + 1].to_ascii_lowercase();
            let b = bytes[i + 2].to_ascii_lowercase();
            if matches!(
                (a, b),
                (b'2', b'f') | (b'2', b'e') | (b'5', b'c') | (b'2', b'5')
            ) {
                return true;
            }
            i += 3;
            continue;
        }
        i += 1;
    }
    false
}

fn percent_decode_path(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Normalizes a URL path, rejecting encoded slash/dot/backslash/percent escapes
/// (`%2f`, `%2e`, `%5c`, `%25`), literal backslashes, and control characters so
/// server/router path differentials cannot bypass route checks.
pub fn normalized_route_path(url: &Url) -> Option<String> {
    let raw_path = url.path();
    if contains_disallowed_percent_escape(raw_path) {
        return None;
    }
    let decoded = percent_decode_path(raw_path)?;
    if decoded.contains('\\') || decoded.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return None;
    }
    let mut segments: Vec<String> = Vec::new();
    for piece in decoded.split('/').filter(|s| !s.is_empty()) {
        if piece == "." {
            continue;
        }
        if piece == ".." {
            segments.pop();
            continue;
        }
        segments.push(piece.to_ascii_lowercase());
    }
    if segments.is_empty() {
        Some("/".to_string())
    } else {
        Some(format!("/{}", segments.join("/")))
    }
}

fn matches_path_prefix_ignore_ascii_case(path: &str, prefix: &str) -> bool {
    let path_bytes = path.as_bytes();
    let prefix_bytes = prefix.as_bytes();
    if path_bytes.len() < prefix_bytes.len() {
        return false;
    }
    if !path_bytes[..prefix_bytes.len()].eq_ignore_ascii_case(prefix_bytes) {
        return false;
    }
    path_bytes.len() == prefix_bytes.len() || path_bytes[prefix_bytes.len()] == b'/'
}

/// Whether `url`'s path falls within the desktop app/auth/callback route allowlist.
pub fn is_desktop_app_route(url: &Url) -> bool {
    if has_credentials(url) {
        return false;
    }
    let Some(path) = normalized_route_path(url) else {
        return false;
    };
    DESKTOP_APP_ROUTE_PREFIXES
        .iter()
        .any(|prefix| matches_path_prefix_ignore_ascii_case(&path, prefix))
}

/// Whether `url` is on the connection origin and points outside the desktop app allowlist.
pub fn is_same_origin_public_route(url: &Url, connection: &Url) -> bool {
    matches_connection_host_and_port(url, connection) && !is_desktop_app_route(url)
}

/// Whether `url` is a clean, non-root, credential-free same-origin public route
/// safe to hand off to the user's default system browser.
pub fn is_valid_public_route_for_browser(url: &Url, connection: &Url) -> bool {
    matches_connection_host_and_port(url, connection)
        && !has_credentials(url)
        && !is_desktop_app_route(url)
        && normalized_route_path(url).is_some()
        && !is_root_path(url)
}

/// Whether `url` resolves to the site root `/`.
pub fn is_root_path(url: &Url) -> bool {
    normalized_route_path(url).as_deref() == Some("/")
}

/// Post-auth workspace routes that confirm embedded sign-in has completed.
/// Excludes `/get-started`, `/login`, `/auth`, `/api`, `/setup`, `/offline`.
pub fn is_post_auth_workspace_route(url: &Url, connection: &Url) -> bool {
    if has_credentials(url) || !matches_connection_host_and_port(url, connection) {
        return false;
    }
    let Some(path) = normalized_route_path(url) else {
        return false;
    };
    matches_path_prefix_ignore_ascii_case(&path, "/dashboard")
        || matches_path_prefix_ignore_ascii_case(&path, "/desktop/finish")
        || matches_path_prefix_ignore_ascii_case(&path, "/wake")
}

pub fn dashboard_url(connection: &Url) -> Option<Url> {
    let mut url = origin(connection)?;
    url.set_path("/dashboard");
    Some(url)
}

pub fn sign_in_url(connection: &Url) -> Option<Url> {
    let mut url = origin(connection)?;
    url.set_path("/sign-in");
    Some(url)
}

/// The website's own sign-in or sign-up page on this connection.
pub fn is_sign_in_page(url: &Url, connection: &Url) -> bool {
    if has_credentials(url) || !matches_connection_host_and_port(url, connection) {
        return false;
    }
    let Some(path) = normalized_route_path(url) else {
        return false;
    };
    matches_path_prefix_ignore_ascii_case(&path, "/sign-in")
        || matches_path_prefix_ignore_ascii_case(&path, "/sign-up")
}

pub fn challenge_for(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn origin(url: &Url) -> Option<Url> {
    if url.scheme() != "https" && url.scheme() != "http" {
        return None;
    }
    let mut origin = url.clone();
    origin.set_path("/");
    origin.set_query(None);
    origin.set_fragment(None);
    origin.set_username("").ok()?;
    origin.set_password(None).ok()?;
    Some(origin)
}

fn random_base64url(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buffer);
    URL_SAFE_NO_PAD.encode(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection() -> Url {
        Url::parse("https://hivra.cloud/dashboard").unwrap()
    }

    #[test]
    fn challenge_matches_rfc_7636() {
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn fresh_requests_are_long_and_unique() {
        let request = Request::new();
        assert_eq!(request.verifier.len(), 43);
        assert_eq!(request.state.len(), 32);
        assert_ne!(Request::new(), request);
    }

    #[test]
    fn browser_url_is_on_the_connection_origin() {
        let request = Request {
            verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".into(),
            state: "state_value_123456".into(),
        };
        assert_eq!(
            request.browser_url(&connection(), Intent::SignUp).unwrap().as_str(),
            "https://hivra.cloud/desktop/sign-in?challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&state=state_value_123456&intent=sign-up"
        );
    }

    #[test]
    fn reads_only_the_auth_callback() {
        let ok = callback(&Url::parse("hivra://auth/callback?code=abc&state=xyz").unwrap());
        assert_eq!(ok, Some(Callback { code: "abc".into(), state: "xyz".into() }));
        assert_eq!(callback(&Url::parse("hivra://auth/callback?code=abc").unwrap()), None);
        assert_eq!(callback(&Url::parse("hivra://other/callback?code=a&state=b").unwrap()), None);
        assert_eq!(callback(&Url::parse("https://auth/callback?code=a&state=b").unwrap()), None);
    }

    #[test]
    fn builds_exchange_and_finish_addresses() {
        assert_eq!(exchange_url(&connection()).unwrap().as_str(), "https://hivra.cloud/api/desktop/session");
        assert_eq!(finish_url(&connection(), "t+1").unwrap().as_str(), "https://hivra.cloud/desktop/finish?ticket=t%2B1");
    }

    #[test]
    fn reads_the_ticket() {
        let ok = serde_json::json!({"success": true, "data": {"ticket": "abc"}});
        assert_eq!(ticket_from_response(&ok), Some("abc".into()));
        assert_eq!(ticket_from_response(&serde_json::json!({"success": false})), None);
    }

    #[test]
    fn spots_sign_in_pages_on_the_same_origin_only() {
        let c = connection();
        assert!(is_sign_in_page(&Url::parse("https://hivra.cloud/sign-in?redirect_url=%2Fdashboard").unwrap(), &c));
        assert!(is_sign_in_page(&Url::parse("https://hivra.cloud/Sign-In/sso").unwrap(), &c));
        assert!(is_sign_in_page(&Url::parse("https://hivra.cloud/sign-up/verify").unwrap(), &c));
        assert!(!is_sign_in_page(&Url::parse("https://hivra.cloud/sign-in-other").unwrap(), &c));
        assert!(!is_sign_in_page(&Url::parse("https://hivra.cloud/dashboard").unwrap(), &c));
        assert!(!is_sign_in_page(&Url::parse("https://evil.example/sign-in").unwrap(), &c));
    }

    #[test]
    fn enforces_desktop_app_route_allowlist_and_blocks_public_marketing_routes() {
        let c = connection();
        for allowed in [
            "https://hivra.cloud/dashboard",
            "https://hivra.cloud/dashboard/drives",
            "https://hivra.cloud/desktop/sign-in?challenge=abc",
            "https://hivra.cloud/desktop/finish?ticket=xyz",
            "https://hivra.cloud/sign-in",
            "https://hivra.cloud/sign-up/verify",
            "https://hivra.cloud/login",
            "https://hivra.cloud/auth/callback",
            "https://hivra.cloud/api/desktop/session",
            "https://hivra.cloud/clerk-assets/x",
            "https://hivra.cloud/get-started/activate?plan=operator",
            "https://hivra.cloud/checkout/success",
            "https://hivra.cloud/wake/123",
            "https://hivra.cloud/setup",
            "https://hivra.cloud/enroll/token",
            "https://hivra.cloud/offline",
        ] {
            let url = Url::parse(allowed).unwrap();
            assert!(is_desktop_app_route(&url), "expected app route: {allowed}");
            assert!(!is_same_origin_public_route(&url, &c), "expected non-public: {allowed}");
        }

        for public_path in [
            "https://hivra.cloud/",
            "https://hivra.cloud",
            "https://hivra.cloud/pricing",
            "https://hivra.cloud./pricing",
            "https://hivra.cloud/enterprise",
            "https://hivra.cloud/docs/getting-started",
            "https://hivra.cloud/terms",
            "https://hivra.cloud/privacy",
            "https://hivra.cloud/blog/launch",
            "https://hivra.cloud/setup.md",
            "https://hivra.cloud/dashboard-marketing",
            "https://hivra.cloud/dashboard/../pricing",
            "https://hivra.cloud/dashboard/%2e%2e/pricing",
            "https://hivra.cloud/dashboard/%2f..%2fpricing",
            "https://hivra.cloud/pricing%2f..%2fdashboard",
            "https://hivra.cloud/dashboard/%252e%252e/pricing",
            "https://hivra.cloud/wa%E2%84%AAe",
            "https://hivra.cloud/%5Cpricing",
            "https://x@hivra.cloud/pricing",
            "https://:p@hivra.cloud/",
            "https://x@hivra.cloud/dashboard",
        ] {
            let url = Url::parse(public_path).unwrap();
            assert!(!is_desktop_app_route(&url), "expected non-app route: {public_path}");
            assert!(is_same_origin_public_route(&url, &c), "expected same-origin public route: {public_path}");
        }

        // Malformed escapes, credentialed URLs, and root `/` must never be handed to the external browser.
        for blocked_from_browser in [
            "https://hivra.cloud/",
            "https://hivra.cloud/%5Cpricing",
            "https://hivra.cloud/dashboard/%2f..%2fpricing",
            "https://hivra.cloud/pricing%2f..%2fdashboard",
            "https://hivra.cloud/dashboard/%252e%252e/pricing",
            "https://x@hivra.cloud/pricing",
            "https://:p@hivra.cloud/pricing",
            "https://x@hivra.cloud/dashboard",
        ] {
            let url = Url::parse(blocked_from_browser).unwrap();
            assert!(
                !is_valid_public_route_for_browser(&url, &c),
                "expected not valid for external browser: {blocked_from_browser}"
            );
        }
        assert!(is_valid_public_route_for_browser(&Url::parse("https://hivra.cloud/pricing").unwrap(), &c));
        assert!(is_valid_public_route_for_browser(&Url::parse("https://hivra.cloud./pricing").unwrap(), &c));

        assert!(is_root_path(&Url::parse("https://hivra.cloud/").unwrap()));
        assert!(is_root_path(&Url::parse("https://hivra.cloud").unwrap()));
        assert!(is_root_path(&Url::parse("https://hivra.cloud/dashboard/..").unwrap()));
        assert!(!is_root_path(&Url::parse("https://hivra.cloud/pricing").unwrap()));
        assert!(!is_same_origin_public_route(&Url::parse("https://example.com/").unwrap(), &c));
        assert!(!is_sign_in_page(&Url::parse("https://x@hivra.cloud/sign-in").unwrap(), &c));
        assert!(is_sign_in_page(&Url::parse("https://hivra.cloud./sign-in").unwrap(), &c));
        assert!(is_post_auth_workspace_route(&Url::parse("https://hivra.cloud/dashboard").unwrap(), &c));
        assert!(is_post_auth_workspace_route(&Url::parse("https://hivra.cloud/desktop/finish?ticket=1").unwrap(), &c));
        assert!(is_post_auth_workspace_route(&Url::parse("https://hivra.cloud/wake/abc").unwrap(), &c));
        for non_post_auth in [
            "https://hivra.cloud/get-started",
            "https://hivra.cloud/login",
            "https://hivra.cloud/auth/callback",
            "https://hivra.cloud/api/auth/session",
            "https://hivra.cloud/setup",
            "https://hivra.cloud/offline",
            "https://x@hivra.cloud/dashboard",
        ] {
            assert!(
                !is_post_auth_workspace_route(&Url::parse(non_post_auth).unwrap(), &c),
                "expected non post-auth route: {non_post_auth}"
            );
        }
        assert_eq!(dashboard_url(&c).unwrap().as_str(), "https://hivra.cloud/dashboard");
        assert_eq!(sign_in_url(&c).unwrap().as_str(), "https://hivra.cloud/sign-in");
    }
}
