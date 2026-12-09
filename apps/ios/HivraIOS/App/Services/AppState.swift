import Foundation
import HivraIOSCore
import SwiftUI

@Observable
@MainActor
final class AppState {
    enum MainTab: Hashable {
        case team
        case approvals
        case fleet
        case settings
    }

    private enum StorageKey {
        static let appearance = "hivra.ios.appearance"
        static let powerUserMode = "hivra.ios.powerUserMode"
        static let environment = "hivra.ios.environment"
    }

    let auth = AuthService()
    let storeKit = StoreKitService()
    let push = PushNotificationService()
    let apiClient: HivraAPIClient

    var environment: HivraEnvironment {
        didSet {
            #if DEBUG
            UserDefaults.standard.set(environment.rawValue, forKey: StorageKey.environment)
            #endif
            Task { await apiClient.setEnvironment(environment) }
        }
    }

    var appearance: HivraAppearanceMode {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: StorageKey.appearance)
        }
    }

    var powerUserMode: Bool {
        didSet {
            UserDefaults.standard.set(powerUserMode, forKey: StorageKey.powerUserMode)
            if powerUserMode {
                Task { await refreshHivraAgents() }
            }
        }
    }

    var selectedTab: MainTab = .team
    var instances: [AgentInstanceSummary] = []
    var hivraAgents: [HivraComputerAgent] = []
    var personas: [MobilePersona] = []
    var billing: BillingUsageSnapshot?
    var hasLoadedInitialData = false
    var isRefreshing = false
    var lastError: String?
    var initialLoadError: String?
    var personasLoadError: String?

    var pendingChatDestination: AgentInstanceSummary?
    var pendingInitialPrompt: String?
    var showLaunchWizardSheet = false
    private var pendingDeepLink: HivraDeepLink?

    init() {
        #if DEBUG
        let savedEnvRaw = UserDefaults.standard.string(forKey: StorageKey.environment)
        let resolvedEnv = savedEnvRaw.flatMap(HivraEnvironment.init(rawValue:)) ?? .defaultEnvironment
        #else
        let resolvedEnv: HivraEnvironment = .production
        #endif
        self.environment = resolvedEnv

        let savedAppearance = UserDefaults.standard.string(forKey: StorageKey.appearance)
        self.appearance = savedAppearance.flatMap(HivraAppearanceMode.init(rawValue:)) ?? .system
        self.powerUserMode = UserDefaults.standard.bool(forKey: StorageKey.powerUserMode)

        let authRef = self.auth
        self.apiClient = HivraAPIClient(environment: resolvedEnv) {
            try await MainActor.run { authRef }.getBearerToken()
        }

        self.push.onDeepLink = { [weak self] link in
            self?.handleDeepLink(link)
        }
    }

    var pendingApprovalInstances: [AgentInstanceSummary] {
        instances.filter { $0.needsAttention }
    }

    func bootstrap() async {
        await auth.configure(environment: environment)
        await push.refreshAuthorizationStatus()
        if auth.isSignedIn {
            await onSignedIn()
        }
    }

    func onSignedIn() async {
        storeKit.startListening(apiClient: apiClient) { [weak self] in
            await self?.refreshBilling()
        }
        await refreshAll()
        if push.authorizationStatus == .authorized {
            UIApplication.shared.registerForRemoteNotifications()
        }
        if let deferred = pendingDeepLink {
            pendingDeepLink = nil
            handleDeepLink(deferred)
        }
    }

    private func resetSignedInState() {
        storeKit.stopListening()
        instances = []
        hivraAgents = []
        billing = nil
        hasLoadedInitialData = false
        initialLoadError = nil
        personasLoadError = nil
        pendingChatDestination = nil
        pendingInitialPrompt = nil
        pendingDeepLink = nil
        showLaunchWizardSheet = false
        lastError = nil
        selectedTab = .team
    }

    /// Called whenever iOS returns the app to `.active` after backgrounding.
    func handleDidBecomeActive() async {
        await apiClient.handleAppDidBecomeActive()
        let wasSignedIn = auth.isSignedIn
        auth.syncFromClerk()
        if wasSignedIn && !auth.isSignedIn {
            resetSignedInState()
            return
        }
        await push.refreshAuthorizationStatus()
        if let err = lastError, err.localizedCaseInsensitiveContains("network connection was lost") {
            lastError = nil
        }
        guard auth.isSignedIn else { return }
        if push.authorizationStatus == .authorized && !push.isRegisteredWithServer {
            UIApplication.shared.registerForRemoteNotifications()
        }
        await refreshInstances()
    }

    func refreshAll() async {
        isRefreshing = true
        lastError = nil
        initialLoadError = nil
        defer {
            isRefreshing = false
        }

        async let instancesOk: Bool = refreshInstances()
        async let billingTask: Void = refreshBilling()
        async let personasTask: Void = loadPersonas()
        let (loadedInstances, _, _) = await (instancesOk, billingTask, personasTask)

        if loadedInstances {
            hasLoadedInitialData = true
            initialLoadError = nil
        } else if !hasLoadedInitialData {
            initialLoadError = lastError ?? "Could not load your specialists. Check your connection and try again."
        }

        if powerUserMode {
            await refreshHivraAgents()
        }
    }

    @discardableResult
    func refreshInstances() async -> Bool {
        do {
            instances = try await apiClient.fetchInstancesSummary()
            return true
        } catch let err as HivraAPIError {
            if case .unauthorized = err {
                await signOut()
            } else {
                lastError = err.localizedDescription
            }
            return false
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func refreshBilling() async -> Bool {
        do {
            billing = try await apiClient.fetchBillingUsage()
            return true
        } catch {
            return false
        }
    }

    func loadPersonas() async {
        personasLoadError = nil
        do {
            let list = try await apiClient.fetchPersonas()
            if !list.isEmpty {
                personas = list
            }
        } catch {
            personasLoadError = error.localizedDescription
        }
    }

    func refreshHivraAgents() async {
        if let list = try? await apiClient.fetchHivraAgents() {
            hivraAgents = list
        }
    }

    func wakeInstance(_ instance: AgentInstanceSummary) async {
        do {
            try await apiClient.performInstanceAction(instanceID: instance.id, action: "start")
            HivraHaptics.medium()
            await refreshInstances()
        } catch {
            lastError = error.localizedDescription
        }
    }

    func signOut() async {
        await push.unregisterFromServer(apiClient: apiClient, environment: environment)
        await auth.signOut()
        resetSignedInState()
    }

    func handleDeepLink(_ link: HivraDeepLink) {
        guard auth.isLoaded && auth.isSignedIn else {
            pendingDeepLink = link
            return
        }
        switch link {
        case .chat(let instanceID), .approval(let instanceID):
            selectedTab = .team
            if let match = instances.first(where: { $0.id == instanceID }) {
                pendingChatDestination = match
            } else {
                Task {
                    await refreshInstances()
                    if let match = instances.first(where: { $0.id == instanceID }) {
                        pendingChatDestination = match
                    }
                }
            }
        case .launch:
            showLaunchWizardSheet = true
        }
    }
}
