const invoke = window.__TAURI__?.core?.invoke;

const enableBtn = document.getElementById("enable-host");
const disableBtn = document.getElementById("disable-host");
const scanBtn = document.getElementById("scan-lan");
const statusEl = document.getElementById("host-status");
const pairingBox = document.getElementById("pairing-box");
const pairingCodeEl = document.getElementById("pairing-code");
const lanListEl = document.getElementById("lan-list");

const optLid = document.getElementById("opt-lid");
const optCmd = document.getElementById("opt-cmd");
const optScreen = document.getElementById("opt-screen");
const optAgents = document.getElementById("opt-agents");
const optLan = document.getElementById("opt-lan");

function readSettings() {
  return {
    lidClosedAwake: Boolean(optLid?.checked),
    allowRemoteCommands: Boolean(optCmd?.checked),
    allowScreenStream: Boolean(optScreen?.checked),
    allowAgents: Boolean(optAgents?.checked),
    lanDiscoverable: Boolean(optLan?.checked),
  };
}

function renderStatus(status) {
  if (!status) return;
  if (status.settings) {
    if (optLid) optLid.checked = Boolean(status.settings.lidClosedAwake);
    if (optCmd) optCmd.checked = Boolean(status.settings.allowRemoteCommands);
    if (optScreen) optScreen.checked = Boolean(status.settings.allowScreenStream);
    if (optAgents) optAgents.checked = Boolean(status.settings.allowAgents);
    if (optLan) optLan.checked = Boolean(status.settings.lanDiscoverable);
  }
  if (status.enabled) {
    const hubSuffix = status.pairedHubUrl ? ` — connected to ${status.pairedHubUrl}` : "";
    statusEl.textContent = `Host Mode active on "${status.name}" (${status.platform}, ${status.powerMode})${hubSuffix}.`;
    pairingCodeEl.textContent = status.pairingCode || "";
    pairingBox.hidden = false;
    enableBtn.hidden = true;
    disableBtn.hidden = false;
  } else {
    statusEl.textContent = `Host Mode is off on "${status.name}" (${status.platform}).`;
    pairingBox.hidden = true;
    enableBtn.hidden = false;
    disableBtn.hidden = true;
  }
}

async function scanLan() {
  if (!invoke || !lanListEl) return;
  lanListEl.textContent = "Scanning local Wi-Fi…";
  try {
    const hosts = await invoke("discover_lan_hosts", { timeoutMs: 1200 });
    lanListEl.textContent = "";
    if (!Array.isArray(hosts) || hosts.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No other Hivra Host computers found on this Wi-Fi yet.";
      lanListEl.appendChild(li);
      return;
    }
    for (const h of hosts) {
      const li = document.createElement("li");
      li.textContent = `${h.name} (${h.platform}/${h.arch}) · ${h.address}:${h.daemonPort} · code ${h.pairingHint}`;
      lanListEl.appendChild(li);
    }
  } catch {
    lanListEl.textContent = "Could not scan local network.";
  }
}

for (const el of [optLid, optCmd, optScreen, optAgents, optLan]) {
  el?.addEventListener("change", async () => {
    if (!invoke) return;
    const status = await invoke("host_mode_update_settings", { settings: readSettings() });
    renderStatus(status);
  });
}

enableBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const settings = readSettings();
  await invoke("host_mode_update_settings", { settings });
  const status = await invoke("host_mode_enable", { lidClosed: settings.lidClosedAwake });
  renderStatus(status);
});

disableBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const status = await invoke("host_mode_disable");
  renderStatus(status);
});

scanBtn?.addEventListener("click", scanLan);

if (invoke) {
  invoke("host_mode_status").then(renderStatus).catch(() => {});
  void scanLan();
}
