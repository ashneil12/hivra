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

const cliPillsEl = document.getElementById("cli-status-pills");
const installCliBtn = document.getElementById("install-cli");
const runDoctorBtn = document.getElementById("run-doctor");
const refreshCliBtn = document.getElementById("refresh-cli-status");
const cliInstallStatusEl = document.getElementById("cli-install-status");
const doctorResultsEl = document.getElementById("doctor-results");
const featureToggleStatusEl = document.getElementById("feature-toggle-status");
const featureCheckboxes = Array.from(document.querySelectorAll("input[data-feature]"));
const optMeshAutostart = document.getElementById("opt-mesh-autostart");

const connectAllBtn = document.getElementById("connect-all-agents");
const refreshMeshBtn = document.getElementById("refresh-mesh");
const broadcastMeshBtn = document.getElementById("broadcast-mesh");
const agentTierEl = document.getElementById("agent-tier");
const agentMoveModeEl = document.getElementById("agent-move-mode");
const optIncludeMcp = document.getElementById("opt-include-mcp");
const optMemoryConsent = document.getElementById("opt-memory-consent");
const agentSetupStatusEl = document.getElementById("agent-setup-status");
const meshRosterEl = document.getElementById("mesh-roster");
const inviteAgentPresetEl = document.getElementById("invite-agent-preset");
const inviteAgentLabelEl = document.getElementById("invite-agent-label");
const copyAgentInviteBtn = document.getElementById("copy-agent-invite");
const inviteAgentStatusEl = document.getElementById("invite-agent-status");
const backfillSourceCheckboxes = Array.from(document.querySelectorAll("input[data-backfill-source]"));
const optBackfillTranscripts = document.getElementById("opt-backfill-transcripts");
const backfillCustomPathEl = document.getElementById("backfill-custom-path");
const scanLocalMemoriesBtn = document.getElementById("scan-local-memories");
const importLocalMemoriesBtn = document.getElementById("import-local-memories");
const backfillStatusEl = document.getElementById("backfill-status");
const backfillResultsEl = document.getElementById("backfill-results");
const memoryStatusPillsEl = document.getElementById("memory-status-pills");
const enableCloudMemoryBtn = document.getElementById("enable-cloud-memory");
const saveCheckpointBtn = document.getElementById("save-memory-checkpoint");
const refreshMemoryStatusBtn = document.getElementById("refresh-memory-status");
const installGbrainBtn = document.getElementById("install-local-gbrain");
const enableGbrainBtn = document.getElementById("enable-local-gbrain");
const disableGbrainBtn = document.getElementById("disable-local-gbrain");
const doctorGbrainBtn = document.getElementById("doctor-local-gbrain");
const memoryEngineStatusEl = document.getElementById("memory-engine-status");
let cloudMemoryEnrolled = false;

let toggling = false;
let scanning = false;
let settingsSeq = 0;
let lastKnownSettings = null;

function readSettings() {
  return {
    ...(lastKnownSettings || {}),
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
    lastKnownSettings = { ...status.settings };
    if (optLid) optLid.checked = Boolean(status.settings.lidClosedAwake);
    if (optCmd) optCmd.checked = Boolean(status.settings.allowRemoteCommands);
    if (optScreen) optScreen.checked = Boolean(status.settings.allowScreenStream);
    if (optAgents) optAgents.checked = Boolean(status.settings.allowAgents);
    if (optLan) optLan.checked = Boolean(status.settings.lanDiscoverable);
  }
  const hostFeatBox = document.getElementById("feat-host-mode");
  if (hostFeatBox) hostFeatBox.checked = Boolean(status.enabled);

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

function addPill(container, text, tone) {
  const span = document.createElement("span");
  span.className = `pill ${tone || ""}`.trim();
  span.textContent = text;
  container.appendChild(span);
}

function renderCliAndFeaturesStatus(info) {
  if (!info) return;
  if (cliPillsEl) {
    cliPillsEl.textContent = "";
    addPill(
      cliPillsEl,
      info.cliInstalled
        ? `CLI: ${info.cliVersion || "installed"}`
        : "CLI: not installed",
      info.cliInstalled ? "ok" : "warn",
    );
    addPill(
      cliPillsEl,
      info.nodeInstalled ? `Node: ${info.nodeVersion}` : "Node.js: missing",
      info.nodeInstalled ? "ok" : "warn",
    );
    addPill(
      cliPillsEl,
      info.meshRunning ? "Mesh: running" : "Mesh: stopped",
      info.meshRunning ? "ok" : "warn",
    );
    addPill(
      cliPillsEl,
      info.sharedMemoryEnrolled ? "Shared Memory: enrolled" : "Shared Memory: not enrolled",
      info.sharedMemoryEnrolled ? "ok" : "warn",
    );
    const agentCount = Array.isArray(info.detectedAgents) ? info.detectedAgents.length : 0;
    addPill(cliPillsEl, `Detected Agents: ${agentCount}`, agentCount > 0 ? "ok" : "");
  }
  if (installCliBtn) {
    installCliBtn.textContent = info.cliInstalled
      ? "Update / Reinstall Hivra CLI"
      : "Install Hivra CLI (1-Click)";
  }
  if (info.features && typeof info.features === "object") {
    for (const box of featureCheckboxes) {
      const key = box.getAttribute("data-feature");
      if (key && typeof info.features[key] === "boolean") {
        box.checked = info.features[key];
      }
    }
    if (optIncludeMcp && typeof info.features["mcp-server"] === "boolean") {
      optIncludeMcp.checked = info.features["mcp-server"];
    }
  }
  if (optMeshAutostart && typeof info.meshAutostartEnabled === "boolean") {
    optMeshAutostart.checked = info.meshAutostartEnabled;
  }
}

async function refreshCliAndFeatures() {
  if (!invoke) return;
  try {
    const info = await invoke("get_cli_and_features_status");
    renderCliAndFeaturesStatus(info);
  } catch (err) {
    if (cliInstallStatusEl) {
      cliInstallStatusEl.textContent = `Could not check CLI status: ${err}`;
    }
  }
}

installCliBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  installCliBtn.disabled = true;
  if (cliInstallStatusEl) cliInstallStatusEl.textContent = "Installing @hivra/cli…";
  try {
    const res = await invoke("install_hivra_cli");
    if (res?.status) renderCliAndFeaturesStatus(res.status);
    if (res?.ok) {
      if (cliInstallStatusEl) cliInstallStatusEl.textContent = "CLI installed — connecting detected agents & starting mesh…";
      try {
        const setupRes = await invoke("run_unified_agent_setup", {
          tier: agentTierEl?.value || "workspace-coop",
          includeMcp: Boolean(optIncludeMcp?.checked),
          acceptMemoryConsent: Boolean(optMemoryConsent?.checked),
        });
        const names = Array.isArray(setupRes?.agents?.installed)
          ? setupRes.agents.installed.map((a) => a.name).join(", ")
          : "";
        if (cliInstallStatusEl) {
          cliInstallStatusEl.textContent = `Ready! Installed CLI & connected ${names || "local agents"} (mesh + boot autostart active).`;
        }
        await Promise.all([refreshMeshRoster(), refreshCliAndFeatures()]);
      } catch {
        if (cliInstallStatusEl) {
          cliInstallStatusEl.textContent = res?.message || "Installed @hivra/cli.";
        }
      }
    } else if (cliInstallStatusEl) {
      const hint = res?.installHint ? ` ${res.installHint}` : "";
      cliInstallStatusEl.textContent = `${res?.message || "Install failed."}${hint}`;
    }
  } catch (err) {
    if (cliInstallStatusEl) cliInstallStatusEl.textContent = `CLI install failed: ${err}`;
  } finally {
    installCliBtn.disabled = false;
  }
});

runDoctorBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  runDoctorBtn.disabled = true;
  if (cliInstallStatusEl) cliInstallStatusEl.textContent = "Running Hivra doctor diagnostics…";
  try {
    const report = await invoke("run_hivra_doctor");
    const checks = Array.isArray(report?.checks) ? report.checks : [];
    if (doctorResultsEl) {
      doctorResultsEl.textContent = "";
      for (const c of checks) {
        const li = document.createElement("li");
        const tag = String(c.status || "info").toUpperCase();
        li.textContent = `[${tag}] ${c.name}: ${c.detail}${c.fix ? ` (Fix: ${c.fix})` : ""}`;
        doctorResultsEl.appendChild(li);
      }
      doctorResultsEl.hidden = checks.length === 0;
    }
    const s = report?.summary;
    if (cliInstallStatusEl && s) {
      cliInstallStatusEl.textContent = `Doctor: ${s.passed} passed, ${s.warned} warnings, ${s.failed} failed.`;
    }
  } catch (err) {
    if (cliInstallStatusEl) cliInstallStatusEl.textContent = `Doctor failed: ${err}`;
  } finally {
    runDoctorBtn.disabled = false;
  }
});

refreshCliBtn?.addEventListener("click", () => {
  void refreshCliAndFeatures();
});

optMeshAutostart?.addEventListener("change", async () => {
  if (!invoke) return;
  const enabled = Boolean(optMeshAutostart.checked);
  optMeshAutostart.disabled = true;
  if (featureToggleStatusEl) {
    featureToggleStatusEl.textContent = `${enabled ? "Enabling" : "Disabling"} login autostart…`;
  }
  try {
    await invoke("set_mesh_autostart", { enabled });
    if (featureToggleStatusEl) {
      featureToggleStatusEl.textContent = `Login autostart ${enabled ? "enabled" : "disabled"}.`;
    }
  } catch (err) {
    optMeshAutostart.checked = !enabled;
    if (featureToggleStatusEl) {
      featureToggleStatusEl.textContent = `Could not update autostart: ${err}`;
    }
  } finally {
    optMeshAutostart.disabled = false;
  }
});

for (const box of featureCheckboxes) {
  box.addEventListener("change", async () => {
    if (!invoke) return;
    const feature = box.getAttribute("data-feature");
    if (!feature) return;
    const enabled = Boolean(box.checked);
    box.disabled = true;
    if (featureToggleStatusEl) {
      featureToggleStatusEl.textContent = `${enabled ? "Enabling" : "Disabling"} ${feature}…`;
    }
    try {
      const res = await invoke("set_feature_flag", { feature, enabled });
      if (res?.status) renderCliAndFeaturesStatus(res.status);
      if (feature === "host-mode") {
        invoke("host_mode_status").then(renderStatus).catch(() => {});
      }
      if (feature === "agent-mesh") {
        void refreshMeshRoster();
      }
      if (featureToggleStatusEl) {
        featureToggleStatusEl.textContent = `${enabled ? "Enabled" : "Disabled"} ${feature}.`;
      }
    } catch (err) {
      box.checked = !enabled;
      if (featureToggleStatusEl) {
        featureToggleStatusEl.textContent = `Could not toggle ${feature}: ${err}`;
      }
    } finally {
      box.disabled = false;
    }
  });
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
  const localPeers = peers.filter((p) => p.location !== "cloud");
  const cloudPeers = peers.filter((p) => p.location === "cloud");
  const groups = [
    { label: `LOCAL AGENTS (this computer — ${localPeers.length})`, list: localPeers },
    { label: `CLOUD AGENTS (Hivra Cloud — ${cloudPeers.length})`, list: cloudPeers },
  ];
  for (const group of groups) {
    if (group.list.length === 0) continue;
    const header = document.createElement("li");
    header.style.fontWeight = "600";
    header.style.opacity = "0.85";
    header.textContent = group.label;
    meshRosterEl.appendChild(header);
    for (const peer of group.list) {
      const li = document.createElement("li");
      const loc = peer.location === "cloud" ? "CLOUD" : "LOCAL";
      const where = peer.location === "cloud"
        ? (peer.computer_id ? ` · ${peer.computer_id}` : "")
        : (peer.host_label ? ` · ${peer.host_label}` : "");
      const aliasTag = peer.alias ? ` as "${peer.alias}"` : "";
      const branch = peer.git_branch ? ` [${peer.git_branch}]` : "";
      const summary = peer.summary ? ` — ${peer.summary}` : "";
      li.textContent = `[${loc}] ${peer.peer_id}${aliasTag} (${peer.runtime}${where}) · ${peer.state}${branch}${summary} `;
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
      const aliasBtn = document.createElement("button");
      aliasBtn.textContent = peer.alias ? `Alias: ${peer.alias}` : "Alias";
      aliasBtn.style.marginLeft = "6px";
      aliasBtn.addEventListener("click", async () => {
        if (!invoke) return;
        const name = window.prompt(`Assign a short alias (e.g. frontend, reviewer) to ${peer.peer_id}:`, peer.alias || "");
        if (!name || !name.trim()) return;
        try {
          await invoke("set_peer_alias", { alias: name.trim(), peerId: peer.peer_id });
          if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Aliased ${peer.peer_id} as "${name.trim()}".`;
          await refreshMeshRoster();
        } catch (err) {
          if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Alias failed: ${err}`;
        }
      });
      li.appendChild(aliasBtn);
      meshRosterEl.appendChild(li);
    }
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
    await Promise.all([refreshMeshRoster(), refreshCliAndFeatures()]);
  } catch (err) {
    if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Agent setup failed: ${err}`;
  } finally {
    connectAllBtn.disabled = false;
  }
});

broadcastMeshBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const note = window.prompt("Broadcast a message to all online local and cloud agents:");
  if (!note || !note.trim()) return;
  try {
    const res = await invoke("broadcast_mesh_peer_message", { body: note.trim() });
    const count = Array.isArray(res?.delivered) ? res.delivered.length : 0;
    if (agentSetupStatusEl) {
      agentSetupStatusEl.textContent = `Broadcast delivered to ${count} online agent(s).`;
    }
  } catch (err) {
    if (agentSetupStatusEl) agentSetupStatusEl.textContent = `Broadcast failed: ${err}`;
  }
});

refreshMeshBtn?.addEventListener("click", () => { void refreshMeshRoster(); });

copyAgentInviteBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  copyAgentInviteBtn.disabled = true;
  if (inviteAgentStatusEl) inviteAgentStatusEl.textContent = "Generating join prompt…";
  try {
    const agent = inviteAgentPresetEl?.value || "grok-bot";
    const label = inviteAgentLabelEl?.value?.trim() || null;
    const res = await invoke("generate_agent_invite", { agent, label });
    const prompt = typeof res?.prompt === "string" ? res.prompt : "";
    if (!prompt) throw new Error("Empty invite prompt");
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(prompt);
      if (inviteAgentStatusEl) {
        inviteAgentStatusEl.textContent = `Copied join prompt for ${res.displayName || agent} (${res.peerId || ""}). Paste it into the agent to connect.`;
      }
    } else if (inviteAgentStatusEl) {
      inviteAgentStatusEl.textContent = prompt;
    }
  } catch (err) {
    if (inviteAgentStatusEl) inviteAgentStatusEl.textContent = `Failed to generate invite: ${err}`;
  } finally {
    copyAgentInviteBtn.disabled = false;
  }
});

function readBackfillSources() {
  return backfillSourceCheckboxes
    .filter((b) => b.checked)
    .map((b) => b.dataset.backfillSource)
    .filter(Boolean);
}

function readBackfillPayload() {
  const sources = readBackfillSources();
  const includeTranscripts = Boolean(optBackfillTranscripts?.checked);
  const customPath = backfillCustomPathEl?.value?.trim() || null;
  if (customPath && !sources.includes("markdown")) sources.push("markdown");
  if (includeTranscripts && !sources.includes("transcripts")) sources.push("transcripts");
  return { sources, includeTranscripts, customPath };
}

function renderBackfillSummary(res, isDryRun) {
  if (!backfillResultsEl) return;
  backfillResultsEl.textContent = "";
  const bySource = res?.bySource && typeof res.bySource === "object" ? Object.entries(res.bySource) : [];
  if (bySource.length === 0) {
    backfillResultsEl.hidden = true;
    return;
  }
  backfillResultsEl.hidden = false;
  const frag = document.createDocumentFragment();
  for (const [src, info] of bySource) {
    const li = document.createElement("li");
    li.textContent = `${src}: ${info?.files ?? 0} file(s) -> ${info?.pages ?? 0} consolidated page(s)`;
    frag.appendChild(li);
  }
  if (!isDryRun && Array.isArray(res?.failures) && res.failures.length > 0) {
    const li = document.createElement("li");
    li.textContent = `Failed (${res.failures.length}): ${res.failures.slice(0, 3).map((f) => `${f.slug}: ${f.error}`).join("; ")}`;
    frag.appendChild(li);
  }
  backfillResultsEl.appendChild(frag);
}

scanLocalMemoriesBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const payload = readBackfillPayload();
  if (payload.sources.length === 0) {
    if (backfillStatusEl) backfillStatusEl.textContent = "Select at least one memory source.";
    if (backfillResultsEl) {
      backfillResultsEl.textContent = "";
      backfillResultsEl.hidden = true;
    }
    return;
  }
  scanLocalMemoriesBtn.disabled = true;
  if (backfillStatusEl) backfillStatusEl.textContent = "Scanning local memories…";
  try {
    const res = await invoke("scan_local_memories", payload);
    if (backfillStatusEl) {
      backfillStatusEl.textContent = `Found ${res?.scannedFiles ?? 0} item(s) -> ${res?.plannedPages ?? 0} consolidated page(s) (${res?.pendingUploadPages ?? 0} new/changed, ${res?.skippedDuplicate ?? 0} duplicates, ${res?.skippedSensitive ?? 0} sensitive skipped).`;
    }
    renderBackfillSummary(res, true);
  } catch (err) {
    if (backfillStatusEl) backfillStatusEl.textContent = `Scan failed: ${err}`;
  } finally {
    scanLocalMemoriesBtn.disabled = false;
  }
});

importLocalMemoriesBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const payload = readBackfillPayload();
  if (payload.sources.length === 0) {
    if (backfillStatusEl) backfillStatusEl.textContent = "Select at least one memory source.";
    if (backfillResultsEl) {
      backfillResultsEl.textContent = "";
      backfillResultsEl.hidden = true;
    }
    return;
  }
  importLocalMemoriesBtn.disabled = true;
  if (scanLocalMemoriesBtn) scanLocalMemoriesBtn.disabled = true;
  if (backfillStatusEl) backfillStatusEl.textContent = "Scrubbing secrets & importing into Shared Memory…";
  try {
    const res = await invoke("import_local_memories", payload);
    if (backfillStatusEl) {
      if (res?.ok === false && res?.error) {
        backfillStatusEl.textContent = `Import blocked: ${res.error}`;
      } else {
        backfillStatusEl.textContent = `Imported ${res?.uploaded ?? 0} consolidated page(s) (${res?.skippedUnchanged ?? 0} unchanged, ${res?.skippedDuplicate ?? 0} duplicates, ${res?.skippedSensitive ?? 0} sensitive skipped, ${res?.failed ?? 0} failed).`;
      }
    }
    renderBackfillSummary(res, false);
  } catch (err) {
    if (backfillStatusEl) backfillStatusEl.textContent = `Import failed: ${err}`;
  } finally {
    importLocalMemoriesBtn.disabled = false;
    if (scanLocalMemoriesBtn) scanLocalMemoriesBtn.disabled = false;
  }
});

async function refreshMemoryStatus() {
  if (!invoke || !memoryStatusPillsEl) return;
  try {
    const res = await invoke("get_memory_engine_status");
    const data = res?.data || {};
    const local = data.local || {};
    const gbrain = data.gbrain || {};
    cloudMemoryEnrolled = Boolean(data.cloudEnrolled || data.enrolled);
    memoryStatusPillsEl.textContent = "";
    addPill(
      memoryStatusPillsEl,
      `Local Memory: ON (${local.pageCount ?? 0} pages, ${local.checkpointCount ?? 0} verified checkpoints)`,
      "ok",
    );
    addPill(
      memoryStatusPillsEl,
      cloudMemoryEnrolled ? "Encrypted Cloud Sync: ON" : "Cloud Sync: OFF (Free 1-Click)",
      cloudMemoryEnrolled ? "ok" : "neutral",
    );
    addPill(
      memoryStatusPillsEl,
      data.localEngine === "gbrain"
        ? `Engine: Managed local gbrain (${gbrain.version || "active"})`
        : "Engine: Built-in Local Brain",
      data.localEngine === "gbrain" ? "ok" : "neutral",
    );
    if (enableCloudMemoryBtn) {
      enableCloudMemoryBtn.textContent = cloudMemoryEnrolled
        ? "Sync Local Memory to Cloud Now"
        : "Enable Encrypted Cloud Sync (Free · Only You)";
    }
    const gInstalled = Boolean(gbrain.installed);
    const gActive = data.localEngine === "gbrain";
    if (installGbrainBtn) installGbrainBtn.hidden = gInstalled && Boolean(gbrain.initialized);
    if (enableGbrainBtn) enableGbrainBtn.hidden = !gInstalled || gActive;
    if (disableGbrainBtn) disableGbrainBtn.hidden = !gActive;
    if (doctorGbrainBtn) doctorGbrainBtn.hidden = !gInstalled;
  } catch (err) {
    memoryStatusPillsEl.textContent = "";
    addPill(memoryStatusPillsEl, "Local Memory: install CLI first", "neutral");
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = `Memory status unavailable: ${err}`;
  }
}

enableCloudMemoryBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  enableCloudMemoryBtn.disabled = true;
  if (memoryEngineStatusEl) {
    memoryEngineStatusEl.textContent = cloudMemoryEnrolled
      ? "Syncing local memory pages to encrypted Hivra Cloud…"
      : "Enabling encrypted Hivra Cloud Memory Sync…";
  }
  try {
    const res = await invoke("enable_cloud_memory_sync", { alreadyEnrolled: cloudMemoryEnrolled });
    if (memoryEngineStatusEl) {
      memoryEngineStatusEl.textContent = res?.text || (res?.ok ? "Encrypted Cloud Memory Sync is active." : res?.error || "Cloud sync updated.");
    }
    await refreshMemoryStatus();
    await refreshCliAndFeatures();
  } catch (err) {
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = `Cloud memory sync failed: ${err}`;
  } finally {
    enableCloudMemoryBtn.disabled = false;
  }
});

saveCheckpointBtn?.addEventListener("click", async () => {
  if (!invoke) return;
  const observed = window.prompt("What check/test output did you actually observe? (Required for [VERIFIED] checkpoint)", "");
  if (!observed || !observed.trim()) {
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = "Checkpoint cancelled — observed check required.";
    return;
  }
  saveCheckpointBtn.disabled = true;
  if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = "Saving verified ground-truth checkpoint…";
  try {
    const res = await invoke("create_memory_checkpoint", { goal: "Desktop verified checkpoint", verified: observed.trim() });
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = res?.text || "Verified checkpoint saved.";
    await refreshMemoryStatus();
  } catch (err) {
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = `Checkpoint failed: ${err}`;
  } finally {
    saveCheckpointBtn.disabled = false;
  }
});

refreshMemoryStatusBtn?.addEventListener("click", () => { void refreshMemoryStatus(); });

let gbrainActionInFlight = false;
const gbrainActionButtons = [installGbrainBtn, enableGbrainBtn, disableGbrainBtn, doctorGbrainBtn];

async function runGbrainAction(action, label) {
  if (!invoke || gbrainActionInFlight) return;
  gbrainActionInFlight = true;
  for (const btn of gbrainActionButtons) {
    if (btn) btn.disabled = true;
  }
  if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = label;
  try {
    const res = await invoke("manage_local_gbrain", { action, postgres: false, dryRun: false });
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = res?.text || res?.error || `gbrain ${action} complete.`;
    await refreshMemoryStatus();
  } catch (err) {
    if (memoryEngineStatusEl) memoryEngineStatusEl.textContent = `gbrain ${action} failed: ${err}`;
  } finally {
    gbrainActionInFlight = false;
    for (const btn of gbrainActionButtons) {
      if (btn) btn.disabled = false;
    }
  }
}

installGbrainBtn?.addEventListener("click", () => { void runGbrainAction("install", "Installing & initializing managed local gbrain (PGLite)…"); });
enableGbrainBtn?.addEventListener("click", () => { void runGbrainAction("enable", "Switching local engine to managed gbrain…"); });
disableGbrainBtn?.addEventListener("click", () => { void runGbrainAction("disable", "Switching back to built-in Local Brain…"); });
doctorGbrainBtn?.addEventListener("click", () => { void runGbrainAction("doctor", "Running managed local gbrain doctor…"); });

if (invoke) {
  invoke("host_mode_status").then(renderStatus).catch(() => {});
  void refreshMemoryStatus();
  void refreshCliAndFeatures();
  void scanLan();
  void refreshMeshRoster();

  // Auto-refresh live roster every 10s while window is visible without piling up overlapping polls.
  let rosterPollInFlight = false;
  const pollRosterSafe = () => {
    if (rosterPollInFlight || document.visibilityState !== "visible") return;
    rosterPollInFlight = true;
    void Promise.resolve(refreshMeshRoster()).finally(() => {
      rosterPollInFlight = false;
    });
  };
  const rosterIntervalId = window.setInterval(pollRosterSafe, 10_000);
  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      pollRosterSafe();
      void refreshCliAndFeatures();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", () => {
    window.clearInterval(rosterIntervalId);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  });
}
