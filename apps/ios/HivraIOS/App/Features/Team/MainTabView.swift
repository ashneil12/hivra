import HivraIOSCore
import SwiftUI

struct MainTabView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    var body: some View {
        @Bindable var state = appState

        TabView(selection: $state.selectedTab) {
            TeamHomeView()
                .tabItem {
                    Label("Team", systemImage: "bubble.left.and.bubble.right")
                }
                .tag(AppState.MainTab.team)

            ApprovalsInboxView()
                .tabItem {
                    Label("Approvals", systemImage: "hand.raised")
                }
                .badge(appState.pendingApprovalInstances.count)
                .tag(AppState.MainTab.approvals)

            if appState.powerUserMode {
                FleetView()
                    .tabItem {
                        Label("Fleet", systemImage: "server.rack")
                    }
                    .tag(AppState.MainTab.fleet)
            }

            SettingsView()
                .tabItem {
                    Label("Settings", systemImage: "gearshape")
                }
                .tag(AppState.MainTab.settings)
        }
        .tint(HivraTheme.crimson(for: scheme))
        .sheet(isPresented: $state.showLaunchWizardSheet) {
            OnboardingWizardView(isModal: true) { readyInstance, firstTask in
                appState.pendingInitialPrompt = firstTask
                appState.pendingChatDestination = readyInstance
                appState.selectedTab = .team
            }
        }
    }
}
