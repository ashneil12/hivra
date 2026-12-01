#if DEBUG
import ClerkKit
import Foundation
import HivraIOSCore
import StoreKit
import SwiftUI
import UIKit

@MainActor
enum OnDeviceSelfTest {
    private static var hasRun = false

    static func runIfRequested(appState: AppState) async {
        guard ProcessInfo.processInfo.arguments.contains("--self-test") else { return }
        guard !hasRun else { return }
        hasRun = true

        print("[HIVRA-SELFTEST] START env=\(appState.environment.rawValue)")
        var passed = 0
        var total = 0

        func record(_ name: String, _ ok: Bool, _ detail: String) {
            total += 1
            if ok { passed += 1 }
            let tag = ok ? "PASS" : "FAIL"
            print("[HIVRA-SELFTEST] \(tag) \(name): \(detail)")
        }

        // 1. Privacy manifest bundled
        if let privacyURL = Bundle.main.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"),
           let data = try? Data(contentsOf: privacyURL),
           let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
           plist["NSPrivacyTracking"] as? Bool == false {
            record("bundle_privacy_manifest", true, "PrivacyInfo.xcprivacy present (\(data.count) bytes)")
        } else {
            record("bundle_privacy_manifest", false, "Missing or invalid PrivacyInfo.xcprivacy")
        }

        // 2. Info.plist URL schemes + encryption exemption
        let urlTypes = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]] ?? []
        let schemes = Set(urlTypes.flatMap { ($0["CFBundleURLSchemes"] as? [String]) ?? [] })
        let exempt = Bundle.main.object(forInfoDictionaryKey: "ITSAppUsesNonExemptEncryption") as? Bool
        record(
            "bundle_url_schemes_and_encryption",
            schemes.contains("hivra") && schemes.contains("cloud.hivra.app") && exempt == false,
            "schemes=\(schemes.sorted()) exempt=\(String(describing: exempt))"
        )

        // 3. Clerk live environment
        record(
            "clerk_init_and_env",
            appState.auth.isLoaded && appState.auth.isGoogleEnabled,
            "loaded=\(appState.auth.isLoaded) signedIn=\(appState.auth.isSignedIn) google=\(appState.auth.isGoogleEnabled) apple=\(appState.auth.isAppleEnabled)"
        )

        // 4. Live Canary REST probes over real iOS URLSession
        await probeEndpoint("live_canary_personas", signedIn: appState.auth.isSignedIn, record: record) {
            let personas = try await appState.apiClient.fetchPersonas()
            return "count=\(personas.count)"
        }
        await probeEndpoint("live_canary_instances", signedIn: appState.auth.isSignedIn, record: record) {
            let instances = try await appState.apiClient.fetchInstancesSummary()
            return "count=\(instances.count)"
        }
        await probeEndpoint("live_canary_billing", signedIn: appState.auth.isSignedIn, record: record) {
            let billing = try await appState.apiClient.fetchBillingUsage()
            return "subscribed=\(billing.subscribed) plan=\(billing.displayPlanName)"
        }
        await probeEndpoint("live_canary_hivra_agents", signedIn: appState.auth.isSignedIn, record: record) {
            let agents = try await appState.apiClient.fetchHivraAgents()
            return "count=\(agents.count)"
        }

        // 5. StoreKit 2 products query
        do {
            let products = try await Product.products(for: HivraConstants.allSubscriptionProductIDs)
            record("storekit_products_query", true, "returned \(products.count) products")
        } catch {
            record("storekit_products_query", false, error.localizedDescription)
        }

        // 6. DeepLinkRouter sanity
        let validChat = DeepLinkRouter.parse(string: "hivra://chat/inst-123") == .chat(instanceID: "inst-123")
        let blockedTraversal = DeepLinkRouter.parse(string: "hivra://chat/../escape") == nil
        record("deeplink_routing", validChat && blockedTraversal, "valid=\(validChat) blockedTraversal=\(blockedTraversal)")

        // 7. SwiftUI layout & crash audit across all screens in Light & Dark mode at iPhone 15 width (393pt)
        let sampleInstance = AgentInstanceSummary(
            id: "demo-1",
            name: "Bea",
            status: "running",
            pendingPrompt: PendingPromptSummary(promptId: "p1", kind: "approval", summary: "Send morning brief", command: "send_brief")
        )
        let sampleApproval = ApprovalPrompt(
            rpcRequestID: "1",
            sessionID: "s1",
            requestID: "r1",
            command: "send_brief --today",
            description: "Send your morning brief",
            choices: [.once, .session, .deny]
        )
        let sampleClarify = ClarifyPrompt(
            rpcRequestID: "2",
            sessionID: "s1",
            questions: [ClarifyQuestionItem(qid: "q1", question: "Tone?", choices: ["Crisp", "Warm"])]
        )

        let screens: [(String, AnyView)] = [
            ("AuthFlowView", AnyView(AuthFlowView().environment(appState))),
            ("OnboardingWizardView", AnyView(OnboardingWizardView(isModal: true) { _, _ in }.environment(appState))),
            ("PaywallView", AnyView(PaywallView(specialistName: "Bea") {}.environment(appState))),
            ("ProvisioningProgressView", AnyView(ProvisioningProgressView(instanceID: "demo-1", agentName: "Bea", emoji: "✨", firstTask: nil, pollIntervalMs: 5000) { _ in }.environment(appState))),
            ("TeamHomeView", AnyView(TeamHomeView().environment(appState))),
            ("ChatView", AnyView(NavigationStack { ChatView(instance: sampleInstance, apiClient: appState.apiClient) }.environment(appState))),
            ("ApprovalCardView", AnyView(ApprovalCardView(prompt: sampleApproval, isSubmitting: false) { _ in }.padding())),
            ("ClarifyCardView", AnyView(ClarifyCardView(prompt: sampleClarify, onSubmit: { _ in }, onCancel: {}).padding())),
            ("ApprovalsInboxView", AnyView(ApprovalsInboxView().environment(appState))),
            ("FleetView", AnyView(FleetView().environment(appState))),
            ("SettingsView", AnyView(SettingsView().environment(appState))),
            ("DeleteAccountView", AnyView(DeleteAccountView().environment(appState))),
        ]

        var layoutFailures: [String] = []
        let targetWidth: CGFloat = 393
        for (name, view) in screens {
            for scheme in [ColorScheme.light, ColorScheme.dark] {
                let host = UIHostingController(rootView: view.preferredColorScheme(scheme))
                host.view.frame = CGRect(x: 0, y: 0, width: targetWidth, height: 852)
                host.view.setNeedsLayout()
                host.view.layoutIfNeeded()
                let fitted = host.sizeThatFits(in: CGSize(width: targetWidth, height: 852))
                if fitted.width > targetWidth + 1.0 {
                    layoutFailures.append("\(name)(\(scheme)): width=\(Int(fitted.width))pt > \(Int(targetWidth))pt")
                }
            }
        }
        record(
            "ui_layout_audit_12_screens",
            layoutFailures.isEmpty,
            layoutFailures.isEmpty ? "24/24 light+dark renders within 393pt" : layoutFailures.joined(separator: "; ")
        )

        // 8. If signed in with a running instance, verify chat credentials read-only
        if appState.auth.isSignedIn, let running = appState.instances.first(where: { $0.isRunning }) {
            do {
                let creds = try await appState.apiClient.fetchMobileChatCredentials(instanceID: running.id)
                switch creds {
                case .ready(let c):
                    record("live_signed_in_chat_credentials", !c.host.isEmpty && !c.token.isEmpty, "host=\(c.host) wsPath=\(c.wsPath)")
                case .pending(let p):
                    record("live_signed_in_chat_credentials", true, "202 pending reason=\(p.reason ?? "warming")")
                case .notRunning(let st, _):
                    record("live_signed_in_chat_credentials", true, "400 status=\(st ?? "stopped")")
                }
            } catch {
                record("live_signed_in_chat_credentials", false, error.localizedDescription)
            }
        }

        print("[HIVRA-SELFTEST] SUMMARY: \(passed)/\(total) PASSED")
        fflush(stdout)
    }

    private static func probeEndpoint(
        _ name: String,
        signedIn: Bool,
        record: (String, Bool, String) -> Void,
        call: () async throws -> String
    ) async {
        do {
            let detail = try await call()
            record(name, true, "200 \(detail)")
        } catch let error as HivraAPIError {
            if !signedIn, case .unauthorized = error {
                record(name, true, "clean 401/unauthorized while signed out")
            } else {
                record(name, false, error.localizedDescription)
            }
        } catch {
            record(name, false, error.localizedDescription)
        }
    }
}
#endif
