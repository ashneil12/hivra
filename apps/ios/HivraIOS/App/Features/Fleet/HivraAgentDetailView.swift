import HivraIOSCore
import SwiftUI
import UIKit

struct HivraAgentDetailView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Environment(AppState.self) private var appState

    @State private var agent: HivraComputerAgent
    @State private var usage: HivraComputerUsage?
    @State private var events: [HivraComputerEvent] = []
    @State private var snapshotsResponse: HivraSnapshotsResponse?
    @State private var toolsResponse: HivraToolsCatalogResponse?

    @State private var isLoading = false
    @State private var activeActionLabel: String?
    @State private var feedbackMessage: String?
    @State private var errorMessage: String?

    @State private var showRenameAlert = false
    @State private var renameDraft = ""
    @State private var cpuDraft: Double = 2
    @State private var ramDraft: Int = 4
    @State private var showAdvancedPower = false
    @State private var showDestroyConfirm = false
    @State private var pendingRestoreSnapshot: HivraComputerSnapshot?

    // gVisor sandbox native command runner
    @State private var commandInput = ""
    @State private var isRunningCommand = false
    @State private var lastExecResult: HivraGvisorExecResult?

    // Tool install modal
    @State private var installingTool: HivraCatalogTool?
    @State private var toolEnvDraft: [String: String] = [:]

    init(agent: HivraComputerAgent) {
        _agent = State(initialValue: agent)
        _renameDraft = State(initialValue: agent.name)
        _cpuDraft = State(initialValue: max(0.5, agent.cpu ?? 2.0))
        _ramDraft = State(initialValue: max(1, agent.ram ?? 4))
    }

    private var caps: HivraManageCapabilities? { agent.manageCapabilities }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                headerCard

                if let errorMessage {
                    ErrorBanner(message: errorMessage) { self.errorMessage = nil }
                }

                if let feedbackMessage {
                    HStack(spacing: 10) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(Color(red: 0.12, green: 0.62, blue: 0.35))
                        Text(feedbackMessage)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                        Spacer()
                        Button {
                            self.feedbackMessage = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(HivraTheme.muted(for: scheme))
                        }
                    }
                    .hivraCard(padding: 12)
                }

                liveUsageCard
                powerControlsCard
                resourcesCard

                if agent.isLinuxSandbox {
                    sandboxCommandCard
                }

                if snapshotsResponse?.supported == true || caps?.restorePoints?.isAvailable == true {
                    restorePointsCard
                }

                if toolsResponse?.supported == true, let tools = toolsResponse?.tools, !tools.isEmpty {
                    toolsCard(tools: tools)
                }

                eventsCard
                detailsCard
                dangerZoneCard
            }
            .padding(18)
        }
        .background(HivraTheme.background(for: scheme).ignoresSafeArea())
        .navigationTitle(agent.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await reloadAll() }
                } label: {
                    if isLoading {
                        ProgressView().scaleEffect(0.8)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
            }
        }
        .refreshable {
            await reloadAll()
        }
        .task {
            await reloadAll()
        }
        .alert("Rename computer", isPresented: $showRenameAlert) {
            TextField("Name", text: $renameDraft)
            Button("Save") {
                let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                Task {
                    await runAction("rename", label: "Renaming…", name: trimmed)
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog(
            "Destroy \(agent.name)?",
            isPresented: $showDestroyConfirm,
            titleVisibility: .visible
        ) {
            Button("Destroy Permanently", role: .destructive) {
                Task { await destroyAgent() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This stops and permanently deletes \(agent.name) and its disk.")
        }
        .confirmationDialog(
            "Restore this snapshot?",
            isPresented: Binding(
                get: { pendingRestoreSnapshot != nil },
                set: { if !$0 { pendingRestoreSnapshot = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let snap = pendingRestoreSnapshot {
                Button("Restore Snapshot", role: .destructive) {
                    Task {
                        await runAction("restore", label: "Restoring snapshot…", snapshotId: snap.id)
                    }
                }
            }
            Button("Cancel", role: .cancel) { pendingRestoreSnapshot = nil }
        } message: {
            Text("The computer's disk will roll back to this restore point.")
        }
        .sheet(item: $installingTool) { tool in
            toolInstallSheet(tool: tool)
        }
    }

    // MARK: - Cards

    private var headerCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    EditorialEyebrow(text: "\(agent.runtimeDisplayName) · \(agent.placementLabel)")
                    Text(agent.name)
                        .font(.system(size: 28, weight: .regular, design: .serif))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                }
                Spacer()
                StatusPill(label: agent.status.capitalized, tone: statusTone)
            }

            if let activeActionLabel {
                HStack(spacing: 8) {
                    ProgressView().scaleEffect(0.8)
                    Text(activeActionLabel)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                }
            }

            if let cpu = agent.cpu, let ram = agent.ram {
                Text("\(formatCPU(cpu)) vCPU · \(ram) GB RAM")
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(HivraTheme.muted(for: scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var liveUsageCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                EditorialEyebrow(text: "Live Telemetry", accent: false)
                Spacer()
                if let age = usage?.formattedAge {
                    Text(age)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                }
            }

            if let usage, usage.supported {
                LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                    metricTile(
                        label: "CPU",
                        value: usage.cpu.map { String(format: "%.1f%%", $0.percent) } ?? "—"
                    )
                    metricTile(
                        label: "Memory",
                        value: usage.formattedMemory ?? "—"
                    )
                    metricTile(
                        label: "Disk",
                        value: usage.formattedDisk ?? "—"
                    )
                    metricTile(
                        label: "Uptime",
                        value: usage.formattedUptime ?? "—"
                    )
                }
            } else {
                Text(usage?.reason ?? caps?.usage?.reason ?? "Live usage appears once the computer is running.")
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var powerControlsCard: some View {
        let startCap = caps?.power?.start
        let stopCap = caps?.power?.stop
        let restartCap = caps?.power?.restart
        let startLabel = caps?.power?.labels?.start ?? "Start"
        let stopLabel = caps?.power?.labels?.stop ?? "Stop"
        let busy = activeActionLabel != nil

        return VStack(alignment: .leading, spacing: 12) {
            EditorialEyebrow(text: "Power & Lifecycle", accent: false)

            HStack(spacing: 10) {
                Button(startLabel) {
                    Task { await runAction("start", label: "Starting…") }
                }
                .buttonStyle(HivraPrimaryButtonStyle())
                .disabled(busy || (startCap != nil && startCap?.isAvailable != true))

                Button(stopLabel) {
                    Task { await runAction("stop", label: "Stopping…") }
                }
                .buttonStyle(HivraSecondaryButtonStyle())
                .disabled(busy || (stopCap != nil && stopCap?.isAvailable != true))
            }

            if restartCap != nil || caps == nil {
                Button("Restart") {
                    Task { await runAction("restart", label: "Restarting…") }
                }
                .buttonStyle(HivraSecondaryButtonStyle())
                .disabled(busy || (restartCap != nil && restartCap?.isAvailable != true))
            }

            if let blockedReason = [startCap, stopCap, restartCap]
                .compactMap({ $0 })
                .first(where: { $0.isUnavailable })?.reason {
                Text(blockedReason)
                    .font(.system(size: 12))
                    .foregroundStyle(HivraTheme.muted(for: scheme))
            }

            DisclosureGroup("Advanced Power & Runtime", isExpanded: $showAdvancedPower) {
                VStack(spacing: 10) {
                    if let forceStop = caps?.power?.forceStop, forceStop.isAvailable {
                        Button("Force Stop") {
                            Task { await runAction("force_stop", label: "Force stopping…") }
                        }
                        .buttonStyle(HivraSecondaryButtonStyle())
                        .disabled(busy)
                    }
                    if let forceRestart = caps?.power?.forceRestart, forceRestart.isAvailable {
                        Button("Force Restart") {
                            Task { await runAction("force_restart", label: "Force restarting…") }
                        }
                        .buttonStyle(HivraSecondaryButtonStyle())
                        .disabled(busy)
                    }
                    if let updateCap = caps?.connectionServiceUpdate, updateCap.isAvailable {
                        Button("Update Runtime Service") {
                            Task { await runAction("update_runtime", label: "Updating runtime…") }
                        }
                        .buttonStyle(HivraSecondaryButtonStyle())
                        .disabled(busy)
                    }
                }
                .padding(.top, 8)
            }
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(HivraTheme.secondary(for: scheme))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var resourcesCard: some View {
        let isServerTypeResize = caps?.resize?.kind == "hetzner-server-type"
        let canResize = !isServerTypeResize && (caps?.resize?.cap.isAvailable ?? true)
        let busy = activeActionLabel != nil

        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                EditorialEyebrow(text: "Identity & Resources", accent: false)
                Spacer()
                Button("Rename") {
                    renameDraft = agent.name
                    showRenameAlert = true
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(HivraTheme.crimson(for: scheme))
                .disabled(busy)
            }

            if canResize {
                Stepper(value: $cpuDraft, in: 0.5 ... 8.0, step: 0.5) {
                    HStack {
                        Text("vCPU")
                            .font(.system(size: 14, weight: .medium))
                        Spacer()
                        Text(formatCPU(cpuDraft))
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                    }
                }

                Stepper(value: $ramDraft, in: 1 ... 24, step: 1) {
                    HStack {
                        Text("Memory")
                            .font(.system(size: 14, weight: .medium))
                        Spacer()
                        Text("\(ramDraft) GB")
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                    }
                }

                Button("Apply Resize") {
                    Task {
                        await runAction("resize", label: "Resizing…", cpu: cpuDraft, ram: ramDraft)
                    }
                }
                .buttonStyle(HivraSecondaryButtonStyle())
                .disabled(busy)
            } else if isServerTypeResize {
                Text("My Cloud server-type resize is managed on the web dashboard.")
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
            } else if let reason = caps?.resize?.cap.reason {
                Text(reason)
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var sandboxCommandCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            EditorialEyebrow(text: "Sandbox Terminal", accent: false)

            HStack(spacing: 8) {
                TextField("uname -a", text: $commandInput)
                    .font(.system(size: 14, design: .monospaced))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(HivraTheme.surface(for: scheme))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                    )

                Button {
                    Task { await runSandboxCommand() }
                } label: {
                    if isRunningCommand {
                        ProgressView().scaleEffect(0.8)
                    } else {
                        Text("Run")
                            .font(.system(size: 14, weight: .semibold))
                    }
                }
                .padding(.horizontal, 16)
                .frame(minHeight: 40)
                .foregroundStyle(HivraTheme.background(for: scheme))
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(HivraTheme.foreground(for: scheme)))
                .disabled(isRunningCommand || commandInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }

            if let res = lastExecResult {
                VStack(alignment: .leading, spacing: 6) {
                    Text("EXIT \(res.exitCode.map(String.init) ?? "—")\(res.timedOut == true ? " · TIMED OUT" : "")")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(res.exitCode == 0 ? HivraTheme.secondary(for: scheme) : HivraTheme.crimson(for: scheme))

                    ScrollView([.horizontal, .vertical]) {
                        let combined = [res.stdout, res.stderr]
                            .compactMap { $0?.trimmingCharacters(in: .newlines) }
                            .filter { !$0.isEmpty }
                            .joined(separator: "\n")
                        Text(combined.isEmpty ? "(no output)" : combined)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 180)
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(HivraTheme.surface(for: scheme))
                    )
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var restorePointsCard: some View {
        let snapshots = snapshotsResponse?.snapshots ?? []
        let busy = activeActionLabel != nil

        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                EditorialEyebrow(text: "Restore Points", accent: false)
                Spacer()
                Button("Create") {
                    Task { await runAction("snapshot", label: "Creating restore point…") }
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(HivraTheme.crimson(for: scheme))
                .disabled(busy || caps?.restorePoints?.isAvailable == false)
            }

            if snapshots.isEmpty {
                Text("No restore points saved yet.")
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
            } else {
                ForEach(snapshots) { snap in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(snap.createdAt.prefix(19).replacingOccurrences(of: "T", with: " "))
                                .font(.system(size: 13, weight: .medium, design: .monospaced))
                            Text("\(snap.status.capitalized) · \(snap.retentionPolicy)")
                                .font(.system(size: 11))
                                .foregroundStyle(HivraTheme.muted(for: scheme))
                        }
                        Spacer()
                        if snap.status == "ready" {
                            Button("Restore") {
                                pendingRestoreSnapshot = snap
                            }
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HivraTheme.crimson(for: scheme))
                            .disabled(busy)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private func toolsCard(tools: [HivraCatalogTool]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            EditorialEyebrow(text: "Installable Tools (MCP)", accent: false)
            ForEach(tools.prefix(10)) { tool in
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tool.name)
                            .font(.system(size: 14, weight: .semibold))
                        if !tool.description.isEmpty {
                            Text(tool.description)
                                .font(.system(size: 12))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                                .lineLimit(2)
                        }
                    }
                    Spacer()
                    Button("Install") {
                        toolEnvDraft = Dictionary(tool.envKeys.map { ($0, "") }, uniquingKeysWith: { first, _ in first })
                        installingTool = tool
                    }
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(HivraTheme.crimson(for: scheme))
                }
                .padding(.vertical, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var eventsCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            EditorialEyebrow(text: "Recent Activity", accent: false)
            if events.isEmpty {
                Text("No lifecycle events recorded yet.")
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
            } else {
                ForEach(events.prefix(10)) { item in
                    HStack(alignment: .top) {
                        Text(item.label)
                            .font(.system(size: 13))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                        Spacer()
                        Text(String(item.createdAt.prefix(16)).replacingOccurrences(of: "T", with: " "))
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(HivraTheme.muted(for: scheme))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var detailsCard: some View {
        let rows: [HivraManageDetail] = {
            if let serverDetails = caps?.details, !serverDetails.isEmpty {
                return serverDetails
            }
            var fallback: [HivraManageDetail] = [
                HivraManageDetail(id: "id", label: "Hivra ID", value: agent.id, copy: true),
                HivraManageDetail(id: "runtime", label: "Runtime", value: agent.runtimeDisplayName),
                HivraManageDetail(id: "placement", label: "Placement", value: agent.placementLabel),
            ]
            if let vmid = agent.vmid {
                fallback.append(HivraManageDetail(id: "vmid", label: "VM ID", value: String(vmid), copy: true))
            }
            return fallback
        }()

        return VStack(alignment: .leading, spacing: 10) {
            EditorialEyebrow(text: "Details", accent: false)
            ForEach(rows) { row in
                HStack(alignment: .firstTextBaseline) {
                    Text(row.label)
                        .font(.system(size: 13))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                    Spacer()
                    Text(row.value)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if row.copy == true {
                        Button {
                            UIPasteboard.general.string = row.value
                            HivraHaptics.light()
                            feedbackMessage = "Copied \(row.label)."
                        } label: {
                            Image(systemName: "doc.on.doc")
                                .font(.system(size: 12))
                                .foregroundStyle(HivraTheme.muted(for: scheme))
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var dangerZoneCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            EditorialEyebrow(text: "Danger Zone")
            Button("Destroy Computer") {
                showDestroyConfirm = true
            }
            .buttonStyle(HivraAccentButtonStyle())
            .disabled(activeActionLabel != nil)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private func toolInstallSheet(tool: HivraCatalogTool) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    EditorialHeader(
                        eyebrow: "Install tool",
                        title: tool.name,
                        subtitle: tool.description
                    )
                    let missingRequired = tool.envFields.contains { field in
                        field.required && (toolEnvDraft[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    }
                    ForEach(tool.envFields) { field in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(field.label ?? field.key)
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                            Group {
                                if field.secret {
                                    SecureField(field.placeholder ?? "Enter \(field.key)", text: Binding(
                                        get: { toolEnvDraft[field.key] ?? "" },
                                        set: { toolEnvDraft[field.key] = $0 }
                                    ))
                                } else {
                                    TextField(field.placeholder ?? "Enter \(field.key)", text: Binding(
                                        get: { toolEnvDraft[field.key] ?? "" },
                                        set: { toolEnvDraft[field.key] = $0 }
                                    ))
                                }
                            }
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(12)
                            .background(RoundedRectangle(cornerRadius: 10).fill(HivraTheme.surface(for: scheme)))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(HivraTheme.border(for: scheme), lineWidth: 1))
                        }
                    }
                    Button("Install on \(agent.name)") {
                        let env = toolEnvDraft.filter { !$0.value.isEmpty }
                        installingTool = nil
                        Task {
                            activeActionLabel = "Installing \(tool.name)…"
                            defer { activeActionLabel = nil }
                            do {
                                try await appState.apiClient.installHivraAgentTool(id: agent.id, toolID: tool.id, env: env)
                                HivraHaptics.success()
                                feedbackMessage = "Installed \(tool.name)."
                                await reloadAll()
                            } catch {
                                errorMessage = error.localizedDescription
                            }
                        }
                    }
                    .buttonStyle(HivraPrimaryButtonStyle())
                    .disabled(activeActionLabel != nil || missingRequired)
                }
                .padding(20)
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Cancel") { installingTool = nil }
                }
            }
        }
    }

    private func metricTile(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label.uppercased())
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.muted(for: scheme))
            Text(value)
                .font(.system(size: 15, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(HivraTheme.surface(for: scheme))
        )
    }

    private var statusTone: HivraStatusTone {
        switch agent.status.lowercased() {
        case "running": .online
        case "provisioning", "starting", "restarting": .warming
        case "error", "failed": .attention
        default: .asleep
        }
    }

    private func formatCPU(_ value: Double) -> String {
        value.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(value)) : String(format: "%.1f", value)
    }

    // MARK: - Actions

    private func reloadAll() async {
        isLoading = true
        defer { isLoading = false }

        do {
            let fresh = try await appState.apiClient.fetchHivraAgentDetail(id: agent.id)
            agent = fresh
            renameDraft = fresh.name
            if let c = fresh.cpu { cpuDraft = max(0.5, c) }
            if let r = fresh.ram { ramDraft = max(1, r) }
        } catch {
            errorMessage = error.localizedDescription
        }

        async let usageTask = try? appState.apiClient.fetchHivraAgentUsage(id: agent.id, cached: false)
        async let eventsTask = try? appState.apiClient.fetchHivraAgentEvents(id: agent.id)
        async let snapsTask = try? appState.apiClient.fetchHivraAgentSnapshots(id: agent.id)
        async let toolsTask = try? appState.apiClient.fetchHivraAgentTools(id: agent.id)

        let (u, ev, sn, tl) = await (usageTask, eventsTask, snapsTask, toolsTask)
        if let u { usage = u }
        if let ev { events = ev }
        if let sn { snapshotsResponse = sn }
        if let tl { toolsResponse = tl }
    }

    private func runAction(
        _ action: String,
        label: String,
        name: String? = nil,
        cpu: Double? = nil,
        ram: Int? = nil,
        snapshotId: String? = nil
    ) async {
        activeActionLabel = label
        errorMessage = nil
        feedbackMessage = nil
        defer { activeActionLabel = nil }

        do {
            try await appState.apiClient.performHivraAgentAction(
                id: agent.id,
                action: action,
                name: name,
                cpu: cpu,
                ram: ram,
                snapshotId: snapshotId
            )
            HivraHaptics.success()
            feedbackMessage = "Completed \(action.replacingOccurrences(of: "_", with: " "))."
            await reloadAll()
            await appState.refreshHivraAgents()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runSandboxCommand() async {
        let parts: [String]
        do {
            parts = try SandboxCommandTokenizer.tokenize(commandInput)
        } catch {
            errorMessage = error.localizedDescription
            return
        }
        guard !parts.isEmpty else { return }

        isRunningCommand = true
        errorMessage = nil
        defer { isRunningCommand = false }

        do {
            lastExecResult = try await appState.apiClient.execGvisorCommand(id: agent.id, argv: parts)
            HivraHaptics.light()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func destroyAgent() async {
        activeActionLabel = "Destroying computer…"
        errorMessage = nil
        defer { activeActionLabel = nil }

        do {
            try await appState.apiClient.deleteHivraAgent(id: agent.id)
            HivraHaptics.warning()
            await appState.refreshHivraAgents()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
