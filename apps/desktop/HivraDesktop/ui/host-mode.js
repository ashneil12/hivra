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

let toggling = false;
let scanning = false;
let settingsSeq = 0;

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
    const hubSuffix = status.pairedHubUrl ? ` \u2014 connected to ${status.pairedHubUrl}` : "";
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
  if (!invoke || !lanListEl || scanning) return;
  scanning = true;
  if (scanBtn) {
    scanBtn.disabled = true;
    scanBtn.textContent = "Scanning Wi-Fi\u2026";
  }
  lanListEl.textContent = "Scanning local Wi-Fi\u2026";
  try {
    const hosts = await invoke("discover_lan_hosts", { timeoutMs: 1200 });
    lanListEl.textContent = "";
    if (!Array.isArray(hosts) || hosts.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No other Hivra Host computers found on this Wi-Fi yet.";
      lanListEl.appendChild(li);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const h of hosts) {
      const li = document.createElement("li");
      li.textContent = `${h.name} (${h.platform}/${h.arch}) \u00b7 ${h.address}:${h.daemonPort} \u00b7 code ${h.pairingHint}`;
      frag.appendChild(li);
    }
    lanListEl.appendChild(frag);
  } catch {
    lanListEl.textContent = "Could not scan local network.";
  } finally {
    scanning = false;
    if (scanBtn) {
      scanBtn.disabled = false;
      scanBtn.textContent = "Scan Wi-Fi for nearby Hivra computers";
    }
  }
}

for (const el of [optLid, optCmd, optScreen, optAgents, optLan]) {
  el?.addEventListener("change", async () => {
    if (!invoke) return;
    const seq = ++settingsSeq;
    try {
      const status = await invoke("host_mode_update_settings", { settings: readSettings() });
      if (seq === settingsSeq) {
        renderStatus(status);
      }
    } catch {
      if (seq === settingsSeq && statusEl) {
        statusEl.textContent = "Could not update Host Mode permissions.";
      }
    }
  });
}

enableBtn?.addEventListener("click", async () => {
  if (!invoke || toggling) return;
  toggling = true;
  enableBtn.disabled = true;
  enableBtn.textContent = "Enabling Host Mode\u2026";
  try {
    const settings = readSettings();
    const status = await invoke("host_mode_enable", {
      lidClosed: settings.lidClosedAwake,
      settings,
    });
    renderStatus(status);
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Could not enable Host Mode: ${err}`;
    }
  } finally {
    toggling = false;
    enableBtn.disabled = false;
    enableBtn.textContent = "Turn this computer into a Hivra Host";
  }
});

disableBtn?.addEventListener("click", async () => {
  if (!invoke || toggling) return;
  toggling = true;
  disableBtn.disabled = true;
  disableBtn.textContent = "Stopping Host Mode\u2026";
  try {
    const status = await invoke("host_mode_disable");
    renderStatus(status);
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Could not stop Host Mode: ${err}`;
    }
  } finally {
    toggling = false;
    disableBtn.disabled = false;
    disableBtn.textContent = "Stop Host Mode & restore power";
  }
});

scanBtn?.addEventListener("click", scanLan);

if (invoke) {
  invoke("host_mode_status").then(renderStatus).catch(() => {});
  void scanLan();
}
