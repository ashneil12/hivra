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
    for (const h of hosts) {
      const li = document.createElement("li");
      li.textContent = `${h.name} (${h.platform}/${h.arch}) \u00b7 ${h.address}:${h.daemonPort} \u00b7 code ${h.pairingHint}`;
      lanListEl.appendChild(li);
    }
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
    await invoke("host_mode_update_settings", { settings });
    const status = await invoke("host_mode_enable", { lidClosed: settings.lidClosedAwake });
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

const connectAllBtn = document.getElementById("connect-all-agents");
const refreshMeshBtn = document.getElementById("refresh-mesh");
const agentTierEl = document.getElementById("agent-tier");
const agentMoveModeEl = document.getElementById("agent-move-mode");
const optIncludeMcp = document.getElementById("opt-include-mcp");
const optMemoryConsent = document.getElementById("opt-memory-consent");
const agentSetupStatusEl = document.getElementById("agent-setup-status");
const meshRosterEl = document.getElementById("mesh-roster");

function renderMeshRoster(data) {
  if (!meshRosterEl) return;
  meshRosterEl.textContent = "";
  const peers = Array.isArray(data?.peers) ? data.peers : [];
  if (peers.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No active local or cloud agents detected yet. Open Claude Code, Codex, or a cloud agent to see them live.";
    meshRosterEl.appendChild(li);
    return;
  }
  for (const peer of peers) {
    const li = document.createElement("li");
    const loc = peer.location === "cloud" ? "Cloud" : "Local";
    const branch = peer.git_branch ? ` [${peer.git_branch}]` : "";
    const summary = peer.summary ? ` — ${peer.summary}` : "";
    li.textContent = `[${loc}] ${peer.peer_id} (${peer.runtime}) · ${peer.state}${branch}${summary} `;
    const moveBtn = document.createElement("button");
    moveBtn.textContent = peer.location === "cloud" ? "Pull to Local" : "Move to Cloud";
    moveBtn.style.marginLeft = "8px";
    moveBtn.addEventListener("click", async () => {
      if (!invoke) return;
      moveBtn.disabled = true;
      try {
        const direction = peer.location === "cloud" ? "local" : "cloud";
        const res = await invoke("trigger_agent_move", {
          direction,
          mode: agentMoveModeEl?.value || "transfer",
          computerId: peer.computer_id || null,
          workspacePath: peer.repo_root || null,
        });
        if (agentSetupStatusEl) {
          agentSetupStatusEl.textContent = `Move (${direction}) status: ${res?.operation?.state || "ok"}`;
        }
      } catch (err) {
        if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Move failed: ${err}`;
      } finally {
        moveBtn.disabled = false;
      }
    });
    li.appendChild(moveBtn);
    const msgBtn = document.createElement("button");
    msgBtn.textContent = "Message";
    msgBtn.style.marginLeft = "6px";
    msgBtn.addEventListener("click", async () => {
      if (!invoke) return;
      const note = window.prompt(`Send a coordination message to ${peer.peer_id}:`);
      if (!note || !note.trim()) return;
      try {
        await invoke("send_mesh_peer_message", { toPeerId: peer.peer_id, body: note.trim() });
        if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Sent message to ${peer.peer_id}.`;
      } catch (err) {
        if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Message failed: ${err}`;
      }
    });
    li.appendChild(msgBtn);
    meshRosterEl.appendChild(li);
  }
}

async function refreshMeshRoster() {
  if (!invoke) return;
  try {
    const data = await invoke("get_unified_mesh_roster");
    renderMeshRoster(data);
  } catch {
    renderMeshRoster({ peers: [] });
  }
}

connectAllBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  connectAllBtn.disabled = true;
  if (agentSetupStatusEl) agentSetupStatusEl.textContent = "Connecting all detected local agents…";
  try {
    const res = await invoke("run_unified_agent_setup", {
      tier: agentTierEl?.value || "workspace-coop",
      includeMcp: Boolean(optIncludeMcp?.checked),
      acceptMemoryConsent: Boolean(optMemoryConsent?.checked),
    });
    const names = Array.isArray(res?.agents?.installed)
      ? res.agents.installed.map((a) => a.name).join(", ")
      : "";
    if (agentSetupStatusEl) {
      agentSetupStatusEl.textContent = `Connected: ${names || "ready"} (tier: ${res?.tier || "workspace-coop"}, MCP: ${res?.includeMcp ? "on" : "zero-MCP"})`;
    }
    await refreshMeshRoster();
  } catch (err) {
    if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Agent setup failed: ${err}`;
  } finally {
    connectAllBtn.disabled = false;
  }
});

refreshMeshBtn?.addEventListener("click", () => { void refreshMeshRoster(); });

if (invoke) {
  invoke("host_mode_status").then(renderStatus).catch(() => {});
  void scanLan();
  void refreshMeshRoster();
}
