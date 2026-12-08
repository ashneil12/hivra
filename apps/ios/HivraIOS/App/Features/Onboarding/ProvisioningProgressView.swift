import HivraIOSCore
import SwiftUI

struct ProvisioningProgressView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    let instanceID: String
    let agentName: String
    let emoji: String
    let firstTask: String?
    let pollIntervalMs: Int
    var onBack: (() -> Void)? = nil
    let onReady: (AgentInstanceSummary) -> Void

    @State private var stage: ProvisioningStage = .requested
    @State private var observedInstance: AgentInstanceSummary?
    @State private var pushPromptDismissed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 24) {
            Spacer(minLength: 12)

            VStack(alignment: .leading, spacing: 14) {
                Text(emoji)
                    .font(.system(size: 46))
                EditorialEyebrow(text: "Observed status")
                Text(stage.headline)
                    .font(.system(size: 30, weight: .regular, design: .serif))
                    .foregroundStyle(HivraTheme.foreground(for: scheme))
                Text(stage.detail)
                    .font(.system(size: 15))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(alignment: .leading, spacing: 12) {
                milestoneRow(title: "Requested \(agentName)", done: true, active: false)
                milestoneRow(
                    title: "Private workspace starting",
                    done: stage == .warmingChat || stage == .ready,
                    active: stage == .requested || stage == .provisioning
                )
                milestoneRow(
                    title: "Live chat ready",
                    done: stage == .ready,
                    active: stage == .warmingChat
                )
            }
            .hivraCard()

            if !pushPromptDismissed && appState.push.authorizationStatus == .notDetermined {
                VStack(alignment: .leading, spacing: 10) {
                    EditorialEyebrow(text: "Don't wait on this screen")
                    Text("Get a push notification the second \(agentName) is online.")
                        .font(.system(size: 14))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                    HStack(spacing: 10) {
                        Button("Notify me") {
                            Task {
                                _ = await appState.push.requestPermissionAndRegister()
                                pushPromptDismissed = true
                            }
                        }
                        .buttonStyle(HivraPrimaryButtonStyle())
                    }
                }
                .hivraCard()
            }

            if case .failed(let message) = stage {
                ErrorBanner(message: message)
                HStack(spacing: 12) {
                    if let onBack {
                        Button("Back") { onBack() }
                            .buttonStyle(HivraSecondaryButtonStyle())
                    }
                    Button("Check Again") {
                        stage = .provisioning
                        Task { await pollUntilReady() }
                    }
                    .buttonStyle(HivraPrimaryButtonStyle())
                }
            }

            Spacer()
        }
        .padding(20)
        .background(HivraTheme.background(for: scheme).ignoresSafeArea())
        .navigationBarBackButtonHidden(true)
        .task {
            UIApplication.shared.isIdleTimerDisabled = true
            defer { UIApplication.shared.isIdleTimerDisabled = false }
            await pollUntilReady()
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
        }
    }

    private func milestoneRow(title: String, done: Bool, active: Bool) -> some View {
        HStack(spacing: 12) {
            if done {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(HivraTheme.emerald)
            } else if active {
                ProgressView().scaleEffect(0.8)
            } else {
                Image(systemName: "circle")
                    .foregroundStyle(HivraTheme.muted(for: scheme))
            }
            Text(title)
                .font(.system(size: 15, weight: active || done ? .medium : .regular))
                .foregroundStyle(active || done ? HivraTheme.foreground(for: scheme) : HivraTheme.muted(for: scheme))
            Spacer()
        }
    }

    private func pollUntilReady() async {
        let interval = LaunchPollingPolicy.clampedPollIntervalSeconds(retryAfterMs: pollIntervalMs)
        let deadline = Date().addingTimeInterval(15 * 60)
        while !Task.isCancelled {
            if Date() >= deadline {
                stage = .failed("Setup is taking longer than expected. Tap Check Again or go back to retry.")
                return
            }
            await appState.refreshInstances()
            let match = appState.instances.first { $0.id == instanceID }
            observedInstance = match
            let nextStage = LaunchPollingPolicy.stage(for: match)
            stage = nextStage

            if case .ready = nextStage, let readyInstance = match {
                HivraHaptics.success()
                onReady(readyInstance)
                return
            }
            if case .failed = nextStage {
                return
            }

            try? await Task.sleep(for: .seconds(interval))
        }
    }
}
