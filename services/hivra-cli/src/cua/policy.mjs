const ALWAYS_BLOCKED_EXACT = new Set([
  "com.apple.securityagent",
  "securityagent",
  "com.apple.coreautha",
  "coreautha",
  "com.apple.authenticationservices.helper",
  "authenticationserviceshelper",
  "com.apple.authorizationhost",
  "authorizationhost",
  "com.apple.localauthentication.uiagent",
  "localauthenticationuiagent",
  "com.apple.loginwindow",
  "loginwindow",
  "com.apple.screensaver.engine",
  "screensaverengine",
  "com.apple.keychainaccess",
  "keychain access",
  "com.apple.passwords",
  "com.apple.passwords.menubar",
  "com.apple.safari.passwordbreachagent",
  "passwords",
  "com.apple.universalaccessauthwarn",
  "universalaccessauthwarn",
  "consent.exe",
  "consent",
  "credentialuibroker.exe",
  "credentialuibroker",
  "logonui.exe",
  "logonui",
  "lockapp.exe",
  "lockapp",
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
  "lxqt-policykit-agent",
  "mate-polkit",
  "xfce-polkit",
  "gcr-prompter",
  "pinentry",
  "pinentry-gtk-2",
  "pinentry-qt",
  "pinentry-gnome3",
  "seahorse",
  "kwalletmanager",
  "kwalletmanager5",
  "kwalletd5",
  "kwalletd6",
  "com.1password.1password",
  "com.agilebits.onepassword7",
  "com.agilebits.onepassword-osx",
  "1password",
  "1password 7",
  "1password.exe",
  "com.bitwarden.desktop",
  "bitwarden",
  "bitwarden.exe",
  "org.keepassxc.keepassxc",
  "keepassxc",
  "keepassxc.exe",
  "keepass",
  "keepass.exe",
  "com.dashlane.dashlanephonefinal",
  "com.dashlane.dashlane",
  "dashlane",
  "dashlane.exe",
  "com.lastpass.lastpass",
  "lastpass",
  "lastpass.exe",
  "me.proton.pass",
  "proton pass",
  "proton-pass",
  "protonpass.exe",
  "com.nordpass.nordpass",
  "nordpass",
  "nordpass.exe",
  "in.sinew.enpass-desktop",
  "enpass",
  "enpass.exe",
  "com.callpod.keeperpasswordmanager",
  "keeper password manager",
  "keeperdesktop.exe",
  "com.siber.roboform",
  "roboform",
  "roboform.exe",
  "com.google.antigravity",
  "com.google.antigravity.helper",
  "antigravity",
]);

const SENSITIVE_SUBSTRINGS = [
  "1password",
  "bitwarden",
  "keepass",
  "dashlane",
  "lastpass",
  "proton pass",
  "proton-pass",
  "nordpass",
  "enpass",
  "roboform",
  "keeperpasswordmanager",
  "securityagent",
  "coreautha",
  "authenticationservices",
  "authorizationhost",
  "localauthentication",
  "keychain access",
  "credentialuibroker",
  "polkit",
  "policykit",
  "pinentry",
  "gcr-prompter",
  "seahorse",
  "kwallet",
  "com.google.antigravity",
  "antigravity",
];

function normalizeAppToken(raw) {
  return String(raw || "")
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/g, "")
    .trim()
    .toLowerCase();
}

export function isSensitiveBlockedWindow(win, env = process.env) {
  if (!win) return false;
  const bundle = normalizeAppToken(win.bundleId);
  const app = normalizeAppToken(win.appName);
  if (bundle && ALWAYS_BLOCKED_EXACT.has(bundle)) return true;
  if (app && ALWAYS_BLOCKED_EXACT.has(app)) return true;
  for (const needle of SENSITIVE_SUBSTRINGS) {
    if ((bundle && bundle.includes(needle)) || (app && app.includes(needle))) return true;
  }

  const customRaw = String(env.HIVRA_CUA_BLOCKED_APPS || "").trim();
  if (customRaw) {
    const customList = customRaw.split(",").map((s) => normalizeAppToken(s)).filter(Boolean);
    for (const token of customList) {
      if ((bundle && bundle.includes(token)) || (app && app.includes(token))) return true;
    }
  }
  return false;
}

export function enforceCuaWindowSafety(win, env = process.env) {
  if (isSensitiveBlockedWindow(win, env)) {
    throw new Error(
      `Blocked by Hivra CUA safety policy: "${win.appName || win.bundleId || "sensitive app"}" is a protected authentication or password-manager window and cannot be inspected or controlled automatically.`,
    );
  }
}
