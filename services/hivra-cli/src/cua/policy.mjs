const ALWAYS_BLOCKED_EXACT = new Set([
  // macOS OS auth & keychain
  "com.apple.securityagent",
  "securityagent",
  "com.apple.coreautha",
  "coreautha",
  "com.apple.keychainaccess",
  "keychain access",
  "com.apple.passwords",
  "com.apple.universalaccessauthwarn",
  "universalaccessauthwarn",
  // Windows OS auth / UAC / credential dialogs
  "consent.exe",
  "credentialuibroker.exe",
  "logonui.exe",
  // Linux polkit / auth dialogs
  "polkit-gnome-authentication-agent-1",
  "polkit-kde-authentication-agent-1",
  "lxqt-policykit-agent",
  "seahorse",
  // Password managers across all OSes
  "com.1password.1password",
  "1password",
  "1password.exe",
  "com.bitwarden.desktop",
  "bitwarden",
  "bitwarden.exe",
  "org.keepassxc.keepassxc",
  "keepassxc",
  "keepassxc.exe",
  "com.dashlane.dashlanephonefinal",
  "dashlane",
  "lastpass",
]);

export function isSensitiveBlockedWindow(win, env = process.env) {
  if (!win) return false;
  const bundle = String(win.bundleId || "").trim().toLowerCase();
  const app = String(win.appName || "").trim().toLowerCase();
  if (bundle && ALWAYS_BLOCKED_EXACT.has(bundle)) return true;
  if (app && ALWAYS_BLOCKED_EXACT.has(app)) return true;

  const customRaw = String(env.HIVRA_CUA_BLOCKED_APPS || "").trim();
  if (customRaw) {
    const customList = customRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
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
