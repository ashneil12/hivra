import HivraIOSCore
import SwiftUI

struct TeamHomeView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    @State private var selectedSpecialist: AgentInstanceSummary?
    @State private var selectedInitialPrompt: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    HStack {
                        HivraWordmark(size: 24)
                        Spacer()
                        Button {
                            HivraHaptics.light()
                            appState.showLaunchWizardSheet = true
                        } label: {
                            Label("Add", systemImage: "plus")
                                .font(.system(size: 14, weight: .semibold))
                                .padding(.horizontal, 14)
                                .frame(minHeight: 36)
                                .foregroundStyle(HivraTheme.background(for: scheme))
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(HivraTheme.foreground(for: scheme))
                                )
                        }
                    }

                    if let error = appState.lastError {
                        ErrorBanner(message: error) { appState.lastError = nil }
                    }

                    if !appState.pendingApprovalInstances.isEmpty {
                        pendingAttentionBanner
                    }

                    if appState.instances.isEmpty && appState.hasLoadedInitialData {
                        emptyTeamCard
                    } else {
                        VStack(spacing: 12) {
                            ForEach(appState.instances) { instance in
                                specialistCard(instance)
                            }
                        }
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 24)
            }
            .refreshable {
                await appState.refreshAll()
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .navigationDestination(item: $selectedSpecialist) { instance in
                ChatView(
                    instance: instance,
                    apiClient: appState.apiClient,
                    initialPrompt: selectedInitialPrompt
                )
                .id(instance.id)
            }
            .onChange(of: appState.pendingChatDestination, initial: true) { _, next in
                if let next {
                    selectedInitialPrompt = appState.pendingInitialPrompt
                    selectedSpecialist = next
                    appState.pendingChatDestination = nil
                    appState.pendingInitialPrompt = nil
                }
            }
        }
    }

    private var pendingAttentionBanner: some View {
        Button {
            if let first = appState.pendingApprovalInstances.first {
                selectedInitialPrompt = nil
                selectedSpecialist = first
            }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "hand.raised.fill")
                    .font(.system(size: 18))
                    .foregroundStyle(HivraTheme.crimson(for: scheme))
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(appState.pendingApprovalInstances.count) specialist waiting on you")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                    Text("Tap to review and approve.")
                        .font(.system(size: 13))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .foregroundStyle(HivraTheme.muted(for: scheme))
            }
            .hivraCard(padding: 14, highlighted: true)
        }
        .buttonStyle(.plain)
    }

    private var emptyTeamCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            EditorialEyebrow(text: "Your team")
            Text("Launch your first specialist")
                .font(.system(size: 28, weight: .regular, design: .serif))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
            Text("Choose Bea for your inbox, Sloane as a founder partner, Pike for engineering, or build your own in two quick steps.")
                .font(.system(size: 15))
                .foregroundStyle(HivraTheme.secondary(for: scheme))
            Button("Pick a specialist") {
                appState.showLaunchWizardSheet = true
            }
            .buttonStyle(HivraAccentButtonStyle())
            .padding(.top, 4)
        }
        .hivraCard(padding: 18)
    }

    private func specialistCard(_ instance: AgentInstanceSummary) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                HivraHaptics.light()
                selectedInitialPrompt = nil
                selectedSpecialist = instance
            } label: {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 10) {
                        Text(instance.name)
                            .font(.system(size: 19, weight: .medium, design: .serif))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                        Spacer()
                        StatusPill(label: instance.consumerStatusLabel, tone: statusTone(for: instance))
                    }

                    if let prompt = instance.pendingPrompt {
                        Text(prompt.summary ?? "Waiting for your approval to continue.")
                            .font(.system(size: 13))
                            .foregroundStyle(HivraTheme.crimson(for: scheme))
                            .lineLimit(2)
                    } else if instance.isProvisioning {
                        Text("Setting up their private workspace…")
                            .font(.system(size: 13))
                            .foregroundStyle(HivraTheme.secondary(for: scheme))
                    } else if !instance.isWakeable {
                        Text("Tap to open live chat")
                            .font(.system(size: 13))
                            .foregroundStyle(HivraTheme.muted(for: scheme))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if instance.isWakeable {
                HStack {
                    Text("Asleep to save resources. Tap Wake or open to resume.")
                        .font(.system(size: 13))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                    Spacer()
                    Button("Wake") {
                        Task { await appState.wakeInstance(instance) }
                    }
                    .font(.system(size: 13, weight: .semibold))
                    .padding(.horizontal, 12)
                    .frame(minHeight: 32)
                    .foregroundStyle(HivraTheme.background(for: scheme))
                    .background(Capsule().fill(HivraTheme.foreground(for: scheme)))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 16, highlighted: instance.needsAttention)
    }

    private func statusTone(for instance: AgentInstanceSummary) -> HivraStatusTone {
        if instance.needsAttention { return .attention }
        if instance.isRunning { return .online }
        if instance.isProvisioning { return .warming }
        return .asleep
    }
}
