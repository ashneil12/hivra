import HivraIOSCore
import SwiftUI

struct ApprovalsInboxView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    EditorialHeader(
                        eyebrow: "Waiting on you",
                        title: "Approvals",
                        subtitle: "Whenever a specialist pauses to confirm a sensitive action, it appears here."
                    )

                    if appState.pendingApprovalInstances.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Image(systemName: "checkmark.seal.fill")
                                .font(.system(size: 26))
                                .foregroundStyle(HivraTheme.emerald)
                            Text("All clear")
                                .font(.system(size: 20, weight: .regular, design: .serif))
                                .foregroundStyle(HivraTheme.foreground(for: scheme))
                            Text("None of your specialists are blocked on an approval right now.")
                                .font(.system(size: 14))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .hivraCard()
                    } else {
                        ForEach(appState.pendingApprovalInstances) { instance in
                            Button {
                                HivraHaptics.light()
                                appState.pendingChatDestination = instance
                                appState.selectedTab = .team
                            } label: {
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack {
                                        Text(instance.name)
                                            .font(.system(size: 18, weight: .semibold))
                                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                                        Spacer()
                                        StatusPill(label: "Needs OK", tone: .attention)
                                    }
                                    if let summary = instance.pendingPrompt?.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(.system(size: 14))
                                            .foregroundStyle(HivraTheme.secondary(for: scheme))
                                            .multilineTextAlignment(.leading)
                                    }
                                    if let command = instance.pendingPrompt?.command, !command.isEmpty {
                                        Text(command)
                                            .font(.system(size: 12, design: .monospaced))
                                            .foregroundStyle(HivraTheme.muted(for: scheme))
                                            .lineLimit(2)
                                    }
                                    Text("Open chat to approve or deny →")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(HivraTheme.crimson(for: scheme))
                                        .padding(.top, 2)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .hivraCard(padding: 16, highlighted: true)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(18)
            }
            .refreshable {
                await appState.refreshInstances()
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
        }
    }
}
