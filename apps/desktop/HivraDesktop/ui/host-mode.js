const invoke = window.__TAURI__?.core?.invoke;

const enableBtn = document.getElementById("enable-host");
const disableBtn = document.getElementById("disable-host");
const scanBtn = document.getElementById("scan-lan");
const statusEl = document.getElementById("host-status");
const pairingBox = document.getElementById("pairing-box");
const pairingCodeEl = document.getElementById("pairing-code");
const lanListEl = document.getElementById("lan-list");

function renderStatus(status) {
  if (!status) return;
  if (status.enabled) {
    statusEl.textContent = `Host Mode active on "${status.name}" (${status.platform}, ${status.powerMode}).`;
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

async function refresh() {
  if (!invoke) return;
  const status = await invoke("host_mode_status");
  renderStatus(status);
}

enableBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const status = await invoke("host_mode_enable", { lidClosed: true });
  renderStatus(status);
});

disableBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const status = await invoke("host_mode_disable");
  renderStatus(status);
});

scanBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  lanListEl.innerHTML = "<li>Scanning local network…</li>";
  const hosts = await invoke("discover_lan_hosts", { timeoutMs: 1500 });
  if (!Array.isArray(hosts) || hosts.length === 0) {
    lanListEl.innerHTML = "<li>No nearby Hivra Hosts found.</li>";
    return;
  }
  lanListEl.innerHTML = hosts
    .map(
      (h) =>
        `<li><strong>${h.name}</strong> (${h.platform}) — ${h.address}:${h.daemonPort} (hint ${h.pairingHint})</li>`,
    )
    .join("");
});

void refresh();
