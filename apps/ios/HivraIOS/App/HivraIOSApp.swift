import HivraIOSCore
import SwiftUI
import UIKit

@MainActor
final class HivraAppDelegate: NSObject, UIApplicationDelegate {
    private var pendingDeviceToken: Data?
    weak var appState: AppState? {
        didSet {
            guard let appState, let token = pendingDeviceToken else { return }
            pendingDeviceToken = nil
            Task { @MainActor in
                await appState.push.handleRegisteredDeviceToken(
                    token,
                    apiClient: appState.apiClient,
                    environment: appState.environment
                )
            }
        }
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        guard let appState else {
            pendingDeviceToken = deviceToken
            return
        }
        Task { @MainActor in
            await appState.push.handleRegisteredDeviceToken(
                deviceToken,
                apiClient: appState.apiClient,
                environment: appState.environment
            )
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        // Simulator or unprovisioned push entitlement: continue cleanly without crashing.
    }
}

@main
struct HivraIOSApp: App {
    @UIApplicationDelegateAdaptor(HivraAppDelegate.self) private var appDelegate
    @State private var appState = AppState()

    var body: some Scene {
        WindowGroup {
            RootContainerView()
                .environment(appState)
                .preferredColorScheme(appState.appearance.colorScheme)
                .onOpenURL { url in
                    if let link = DeepLinkRouter.parse(url) {
                        appState.handleDeepLink(link)
                    }
                }
                .task {
                    appDelegate.appState = appState
                    await appState.bootstrap()
                    #if DEBUG
                    await OnDeviceSelfTest.runIfRequested(appState: appState)
                    #endif
                }
        }
    }
}

private struct RootContainerView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AppState.self) private var appState
    @State private var onboardingFlowActive = false

    var body: some View {
        Group {
            if !appState.auth.isLoaded {
                VStack(spacing: 16) {
                    HivraWordmark(size: 30)
                    ProgressView()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            } else if !appState.auth.isSignedIn {
                AuthFlowView()
            } else if !appState.hasLoadedInitialData {
                VStack(spacing: 16) {
                    HivraWordmark(size: 28)
                    if let err = appState.initialLoadError {
                        ErrorBanner(message: err)
                            .padding(.horizontal, 20)
                        Button("Retry") {
                            Task { await appState.refreshAll() }
                        }
                        .buttonStyle(HivraPrimaryButtonStyle())
                        .padding(.horizontal, 40)
                    } else {
                        ProgressView()
                        Text("Loading your team…")
                            .font(.system(size: 14))
                            .foregroundStyle(HivraTheme.secondary(for: scheme))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            } else if (appState.instances.isEmpty && !appState.powerUserMode) || onboardingFlowActive {
                OnboardingWizardView(isModal: false) { readyInstance, firstTask in
                    onboardingFlowActive = false
                    appState.pendingInitialPrompt = firstTask
                    appState.pendingChatDestination = readyInstance
                    appState.selectedTab = .team
                }
                .onAppear {
                    onboardingFlowActive = true
                }
            } else {
                MainTabView()
            }
        }
        .onChange(of: appState.auth.isSignedIn) { _, signedIn in
            if !signedIn {
                onboardingFlowActive = false
            }
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                Task { await appState.handleDidBecomeActive() }
            }
        }
    }
}
