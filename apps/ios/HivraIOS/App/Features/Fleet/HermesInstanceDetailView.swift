import HivraIOSCore
import SwiftUI
import UIKit

struct HermesInstanceDetailView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Environment(AppState.self) private var appState

    @State private var instance: AgentInstanceSummary
    @State private var detail: HermesInstanceDetail?
    @State private var overview: HermesConsoleOverview?
    @State private var logs: HermesConsoleLogs?

    @State private var isLoading = false
    @State private var isLoadingLogs = false
    @State private var activeActionLabel: String?
    @State private var feedbackMessage: String?
    @State private var errorMessage: String?

    @State private var showRenameAlert = false
    @State private var renameDraft = ""
    @State private var showDeleteConfirm = false
    @State private var openChat = false

    init(instance: AgentInstanceSummary) {
        _instance = State(initialValue: instance)
        _renameDraft = State(initialValue: instance.name)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                headerCard

                Button {
                    HivraHaptics.light()
                    openChat = true
                } label: {
                    Label("Open Native Live Chat", systemImage: "bubble.left.and.bubble.right.fill")
                }
                .buttonStyle(HivraPrimaryButtonStyle())

                if let errorMessage {
                    ErrorBanner(message: errorMessage) { self.errorMessage = nil }
                }

                if let feedbackMessage {
                    HStack(spacing: 10) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(Color(red: 0.12, green: 0.62, blue: 0.35))
                        Text(feedbackMessage)
                            .font(.system(size: 13, weight: .medium))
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

                liveStatsCard
                controlsCard
                logsCard
                specsCard
                dangerZoneCard
            }
            .padding(18)
        }
        .background(HivraTheme.background(for: scheme).ignoresSafeArea())
        .navigationTitle(instance.name)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(isPresented: $openChat) {
            ChatView(instance: instance, apiClient: appState.apiClient)
        }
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
        .alert("Rename specialist", isPresented: $showRenameAlert) {
            TextField("Name", text: $renameDraft)
            Button("Save") {
                let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { return }
                Task { await renameSpecialist(trimmed) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog(
            "Delete \(instance.name)?",
            isPresented: $showDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button("Delete Permanently", role: .destructive) {
                Task { await deleteSpecialist() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This stops and permanently deletes \(instance.name) and its workspace.")
        }
    }

    // MARK: - Cards

    private var headerCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4) {
                    EditorialEyebrow(text: "Hermes Specialist")
                    Text(detail?.name ?? instance.name)
                        .font(.system(size: 28, weight: .regular, design: .serif))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                }
                Spacer()
                StatusPill(label: instance.consumerStatusLabel, tone: statusTone)
            }

            if let activeActionLabel {
                HStack(spacing: 8) {
                    ProgressView().scaleEffect(0.8)
                    Text(activeActionLabel)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                }
            }

            if let cpu = detail?.cpuLimit ?? instance.cpuLimit,
               let ram = detail?.ramLimit ?? instance.ramLimit {
                Text("\(formatCPU(cpu)) vCPU · \(ram) MB RAM · \(detail?.resourceTier ?? "standard")")
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(HivraTheme.muted(for: scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var liveStatsCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                EditorialEyebrow(text: "Container Telemetry", accent: false)
                Spacer()
                if let liveStatus = overview?.status {
                    Text(liveStatus.uppercased())
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                }
            }

            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                statTile(label: "CPU", value: overview?.cpu ?? "—")
                statTile(label: "Memory", value: overview?.memory ?? "—")
                statTile(label: "Uptime", value: overview?.uptime ?? "—")
                statTile(label: "Network", value: overview?.network ?? "—")
            }

            if let err = overview?.error, !err.isEmpty {
                Text(err)
                    .font(.system(size: 12))
                    .foregroundStyle(HivraTheme.muted(for: scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var controlsCard: some View {
        let busy = activeActionLabel != nil
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                EditorialEyebrow(text: "Power & Maintenance", accent: false)
                Spacer()
                Button("Rename") {
                    renameDraft = detail?.name ?? instance.name
                    showRenameAlert = true
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(HivraTheme.crimson(for: scheme))
                .disabled(busy)
            }

            HStack(spacing: 10) {
                Button("Start") {
                    Task { await runInstanceAction("start", label: "Starting specialist…") }
                }
                .buttonStyle(HivraPrimaryButtonStyle())
                .disabled(busy || instance.isRunning)

                Button("Stop") {
                    Task { await runInstanceAction("stop", label: "Stopping specialist…") }
                }
                .buttonStyle(HivraSecondaryButtonStyle())
                .disabled(busy || !instance.isRunning)
            }

            HStack(spacing: 10) {
                Button("Restart VM") {
                    Task { await runInstanceAction("restart", label: "Restarting VM…") }
                }
                .buttonStyle(HivraSecondaryButtonStyle())
                .disabled(busy)

                Button("Restart Gateway") {
                    Task { await runInstanceAction("restart_gateway", label: "Restarting gateway…") }
                }
                .buttonStyle(HivraSecondaryButtonStyle())
                .disabled(busy || !instance.isRunning)
            }

            Button("Sync Plan Resource Caps") {
                Task { await syncResourceCaps() }
            }
            .buttonStyle(HivraSecondaryButtonStyle())
            .disabled(busy)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var logsCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                EditorialEyebrow(text: "Live Logs", accent: false)
                Spacer()
                if let source = logs?.source {
                    Text(source.split(separator: "/").last.map(String.init) ?? source)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                }
                Button {
                    Task { await fetchLogs() }
                } label: {
                    if isLoadingLogs {
                        ProgressView().scaleEffect(0.75)
                    } else {
                        Text(logs == nil ? "Load Logs" : "Refresh")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(HivraTheme.crimson(for: scheme))
                    }
                }
                .disabled(isLoadingLogs)
            }

            if let logs {
                ScrollView([.horizontal, .vertical]) {
                    Text(logs.logs)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 240)
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HivraTheme.surface(for: scheme))
                )

                Button("Copy Logs") {
                    UIPasteboard.general.string = logs.logs
                    HivraHaptics.light()
                    feedbackMessage = "Copied logs to clipboard."
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(HivraTheme.secondary(for: scheme))
            } else {
                Text("Tap Load Logs to fetch the last 200 lines directly from the specialist container.")
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var specsCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            EditorialEyebrow(text: "Technical Specs", accent: false)
            specRow("Instance ID", value: instance.id, copyable: true)
            if let provider = detail?.provider ?? instance.provider {
                specRow("Provider", value: provider)
            }
            if let tier = detail?.resourceTier {
                specRow("Resource Tier", value: tier)
            }
            if let ip = detail?.publicIpv4 {
                specRow("IPv4", value: ip, copyable: true)
            }
            if let detail {
                specRow("Backups", value: detail.backupsEnabled ? "Enabled" : "Off")
            }
            if let created = detail?.createdAt ?? instance.createdAt {
                specRow("Created", value: String(created.prefix(16)).replacingOccurrences(of: "T", with: " "))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private var dangerZoneCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            EditorialEyebrow(text: "Danger Zone")
            Button("Delete Specialist") {
                showDeleteConfirm = true
            }
            .buttonStyle(HivraAccentButtonStyle())
            .disabled(activeActionLabel != nil)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16)
    }

    private func statTile(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label.uppercased())
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.muted(for: scheme))
            Text(value)
                .font(.system(size: 14, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(HivraTheme.surface(for: scheme)))
    }

    private func specRow(_ label: String, value: String, copyable: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
                .font(.system(size: 13))
                .foregroundStyle(HivraTheme.secondary(for: scheme))
            Spacer()
            Text(value)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
                .lineLimit(1)
                .truncationMode(.middle)
            if copyable {
                Button {
                    UIPasteboard.general.string = value
                    HivraHaptics.light()
                    feedbackMessage = "Copied \(label)."
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 12))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                }
            }
        }
    }

    private var statusTone: HivraStatusTone {
        if instance.needsAttention { return .attention }
        if instance.isRunning { return .online }
        if instance.isProvisioning { return .warming }
        return .asleep
    }

    private func formatCPU(_ value: Double) -> String {
        value.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(value)) : String(format: "%.1f", value)
    }

    // MARK: - Actions

    private func reloadAll() async {
        isLoading = true
        defer { isLoading = false }

        async let detailTask = try? appState.apiClient.fetchInstanceDetail(id: instance.id)
        async let overviewTask = try? appState.apiClient.fetchInstanceConsoleOverview(id: instance.id)
        let (d, o) = await (detailTask, overviewTask)
        if let d {
            detail = d
            renameDraft = d.name
        }
        if let o { overview = o }
        await appState.refreshInstances()
        if let updated = appState.instances.first(where: { $0.id == instance.id }) {
            instance = updated
        }
    }

    private func fetchLogs() async {
        isLoadingLogs = true
        errorMessage = nil
        defer { isLoadingLogs = false }
        do {
            logs = try await appState.apiClient.fetchInstanceConsoleLogs(id: instance.id)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func runInstanceAction(_ action: String, label: String) async {
        activeActionLabel = label
        errorMessage = nil
        feedbackMessage = nil
        defer { activeActionLabel = nil }
        do {
            try await appState.apiClient.performInstanceAction(instanceID: instance.id, action: action)
            HivraHaptics.success()
            feedbackMessage = "Completed \(action.replacingOccurrences(of: "_", with: " "))."
            await reloadAll()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func renameSpecialist(_ newName: String) async {
        activeActionLabel = "Renaming…"
        errorMessage = nil
        defer { activeActionLabel = nil }
        do {
            let saved = try await appState.apiClient.renameInstance(id: instance.id, name: newName)
            HivraHaptics.success()
            feedbackMessage = "Renamed to \(saved)."
            await reloadAll()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func syncResourceCaps() async {
        activeActionLabel = "Syncing resource caps…"
        errorMessage = nil
        defer { activeActionLabel = nil }
        do {
            try await appState.apiClient.syncInstanceResourceTier(id: instance.id)
            HivraHaptics.success()
            feedbackMessage = "Resource caps synced to your current plan."
            await reloadAll()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func deleteSpecialist() async {
        activeActionLabel = "Deleting specialist…"
        errorMessage = nil
        defer { activeActionLabel = nil }
        do {
            try await appState.apiClient.deleteInstance(instanceID: instance.id)
            HivraHaptics.warning()
            await appState.refreshInstances()
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
