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
        let args = ProcessInfo.processInfo.arguments
        let runSelfTest = args.contains("--self-test")
        let runLiveWSQA = args.contains("--live-ws-qa")
        let runLiveLaunchQA = args.contains("--live-launch-qa")
        let verifyCleanupIdx = args.firstIndex(of: "--verify-and-cleanup")
        let verifyCleanupID = verifyCleanupIdx.flatMap { args.count > $0 + 1 ? args[$0 + 1] : nil }
        guard runSelfTest || runLiveWSQA || runLiveLaunchQA || verifyCleanupID != nil else { return }
        guard !hasRun else { return }
        hasRun = true

        if let cleanupID = verifyCleanupID {
            await runVerifyAndCleanup(instanceID: cleanupID, appState: appState)
            return
        }
        if runLiveWSQA {
            await runLiveWebSocketQA(appState: appState)
            return
        }
        if runLiveLaunchQA {
            await runLiveLaunchQAEndToEnd(appState: appState)
            return
        }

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

        let sampleComputer = HivraComputerAgent(
            id: "comp-1",
            name: "Dev Box",
            type: "linux-desktop",
            status: "running",
            cpu: 4,
            ram: 8,
            deploymentMode: "hivra-managed",
            computerSubstrate: "proxmox-kvm",
            computerProfile: "ubuntu-desktop"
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
            ("HivraAgentDetailView", AnyView(NavigationStack { HivraAgentDetailView(agent: sampleComputer) }.environment(appState))),
            ("HermesInstanceDetailView", AnyView(NavigationStack { HermesInstanceDetailView(instance: sampleInstance) }.environment(appState))),
            ("PowerLaunchView", AnyView(PowerLaunchView { _ in }.environment(appState))),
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
            "ui_layout_audit_15_screens",
            layoutFailures.isEmpty,
            layoutFailures.isEmpty ? "30/30 light+dark renders within 393pt" : layoutFailures.joined(separator: "; ")
        )

        // 8. If signed in, verify read-only Power-User detail + telemetry endpoints on Canary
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

            await probeEndpoint("live_power_instance_detail", signedIn: true, record: record) {
                let d = try await appState.apiClient.fetchInstanceDetail(id: running.id)
                return "name=\(d.name) tier=\(d.resourceTier ?? "none")"
            }
            await probeEndpoint("live_power_instance_overview", signedIn: true, record: record) {
                let o = try await appState.apiClient.fetchInstanceConsoleOverview(id: running.id)
                return "status=\(o.status) cpu=\(o.cpu)"
            }
        }

        if appState.auth.isSignedIn, let firstAgent = appState.hivraAgents.first {
            await probeEndpoint("live_power_hivra_agent_detail", signedIn: true, record: record) {
                let d = try await appState.apiClient.fetchHivraAgentDetail(id: firstAgent.id)
                return "name=\(d.name) caps=\(d.manageCapabilities != nil)"
            }
            await probeEndpoint("live_power_hivra_agent_events", signedIn: true, record: record) {
                let ev = try await appState.apiClient.fetchHivraAgentEvents(id: firstAgent.id)
                return "events=\(ev.count)"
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

    // MARK: - Live Real-Box WebSocket QA (--live-ws-qa)

    private static func runLiveWebSocketQA(appState: AppState) async {
        print("[HIVRA-LIVE-QA] START env=\(appState.environment.rawValue)")
        fflush(stdout)
        var passed = 0
        var total = 0

        func record(_ name: String, _ ok: Bool, _ detail: String) {
            total += 1
            if ok { passed += 1 }
            print("[HIVRA-LIVE-QA] \(ok ? "PASS" : "FAIL") \(name): \(detail)")
            fflush(stdout)
        }

        guard appState.auth.isSignedIn else {
            record("auth_session", false, "Not signed in on device")
            print("[HIVRA-LIVE-QA] SUMMARY: \(passed)/\(total) PASSED")
            fflush(stdout)
            return
        }
        record("auth_session", true, "signedIn user=\(appState.auth.userEmail ?? "unknown")")

        await appState.refreshAll()
        let billing = appState.billing
        record(
            "billing_headroom",
            billing?.canLaunchMobileSpecialist == true,
            "plan=\(billing?.displayPlanName ?? "none") instances=\(appState.instances.count) hivraAgents=\(appState.hivraAgents.count)"
        )

        guard let target = appState.instances.first(where: { $0.isRunning }) else {
            record("running_instance", false, "No running instance found (count=\(appState.instances.count))")
            print("[HIVRA-LIVE-QA] SUMMARY: \(passed)/\(total) PASSED")
            fflush(stdout)
            return
        }
        record("running_instance", true, "id=\(target.id) name=\(target.name)")

        await runLiveChatRoundTrip(
            instanceID: target.id,
            promptText: "Reply with exactly: HIVRA_IOS_QA_OK",
            expectedToken: "HIVRA_IOS_QA_OK",
            cleanupSession: true,
            apiClient: appState.apiClient,
            record: record
        )

        print("[HIVRA-LIVE-QA] SUMMARY: \(passed)/\(total) PASSED")
        fflush(stdout)
    }

    // MARK: - Live Disposable Launch -> Poll -> Chat -> Teardown QA (--live-launch-qa)

    private static func runLiveLaunchQAEndToEnd(appState: AppState) async {
        print("[HIVRA-LAUNCH-QA] START env=\(appState.environment.rawValue)")
        fflush(stdout)
        var passed = 0
        var total = 0

        func record(_ name: String, _ ok: Bool, _ detail: String) {
            total += 1
            if ok { passed += 1 }
            print("[HIVRA-LAUNCH-QA] \(ok ? "PASS" : "FAIL") \(name): \(detail)")
            fflush(stdout)
        }

        guard appState.auth.isSignedIn else {
            record("auth_session", false, "Not signed in on device")
            print("[HIVRA-LAUNCH-QA] SUMMARY: \(passed)/\(total) PASSED")
            fflush(stdout)
            return
        }

        await appState.refreshAll()
        let preExistingIDs = Set(appState.instances.map(\.id))
        record("pre_existing_snapshot", true, "count=\(preExistingIDs.count)")

        var createdID: String?
        do {
            let launch = try await appState.apiClient.launchMobileSpecialist(
                MobileLaunchRequest(
                    personaId: "atlas",
                    agentName: "QA Temp",
                    firstTask: "Reply with exactly: LAUNCH_QA_OK"
                )
            )
            createdID = launch.instance.id
            record("mobile_launch_post", true, "created id=\(launch.instance.id) pollMs=\(launch.polling.retryAfterMs)")

            // Poll up to 6 minutes for status == running
            var isReady = false
            let deadline = Date().addingTimeInterval(360)
            var lastStatus = "requested"
            while Date() < deadline {
                let list = try await appState.apiClient.fetchInstancesSummary()
                if let row = list.first(where: { $0.id == launch.instance.id }) {
                    if row.status != lastStatus {
                        lastStatus = row.status
                        print("[HIVRA-LAUNCH-QA] STATUS id=\(row.id) status=\(row.status)")
                        fflush(stdout)
                    }
                    if row.isRunning {
                        isReady = true
                        break
                    }
                    if row.status.lowercased() == "error" || row.status.lowercased() == "failed" {
                        break
                    }
                }
                try? await Task.sleep(for: .seconds(5))
            }
            record("provision_to_running", isReady, "finalStatus=\(lastStatus)")

            if isReady {
                await runLiveChatRoundTrip(
                    instanceID: launch.instance.id,
                    promptText: "Reply with exactly: LAUNCH_QA_OK",
                    expectedToken: "LAUNCH_QA_OK",
                    cleanupSession: false,
                    apiClient: appState.apiClient,
                    record: record
                )
            }
        } catch {
            record("mobile_launch_flow", false, error.localizedDescription)
        }

        // Unconditional cleanup of ONLY the disposable QA instance
        if let qaID = createdID {
            do {
                try await appState.apiClient.deleteInstance(instanceID: qaID)
                let afterList = try await appState.apiClient.fetchInstancesSummary()
                let stillPresent = afterList.contains { $0.id == qaID }
                let preExistingIntact = preExistingIDs.isSubset(of: Set(afterList.map(\.id)))
                record(
                    "disposable_teardown_verified",
                    !stillPresent && preExistingIntact,
                    "removed=\(!stillPresent) preExistingIntact=\(preExistingIntact)"
                )
            } catch {
                record("disposable_teardown_verified", false, "FAILED to delete \(qaID): \(error.localizedDescription)")
            }
        }

        print("[HIVRA-LAUNCH-QA] SUMMARY: \(passed)/\(total) PASSED")
        fflush(stdout)
    }

    private static func runVerifyAndCleanup(instanceID: String, appState: AppState) async {
        print("[HIVRA-CLEANUP-QA] START id=\(instanceID)")
        fflush(stdout)
        var passed = 0
        var total = 0

        func record(_ name: String, _ ok: Bool, _ detail: String) {
            total += 1
            if ok { passed += 1 }
            print("[HIVRA-CLEANUP-QA] \(ok ? "PASS" : "FAIL") \(name): \(detail)")
            fflush(stdout)
        }

        await appState.refreshInstances()
        if let row = appState.instances.first(where: { $0.id == instanceID }) {
            record("launched_instance_observed", true, "name=\(row.name) status=\(row.status)")
            if row.isRunning {
                await runLiveChatRoundTrip(
                    instanceID: instanceID,
                    promptText: "Reply with exactly: LAUNCH_QA_OK",
                    expectedToken: "LAUNCH_QA_OK",
                    cleanupSession: false,
                    apiClient: appState.apiClient,
                    record: record
                )
            }
            do {
                try await appState.apiClient.deleteInstance(instanceID: instanceID)
                let after = try await appState.apiClient.fetchInstancesSummary()
                let removed = !after.contains { $0.id == instanceID }
                record("disposable_teardown_verified", removed, "removed=\(removed) remainingCount=\(after.count)")
            } catch {
                record("disposable_teardown_verified", false, error.localizedDescription)
            }
        } else {
            record("launched_instance_observed", true, "already removed (remainingCount=\(appState.instances.count))")
        }

        print("[HIVRA-CLEANUP-QA] SUMMARY: \(passed)/\(total) PASSED")
        fflush(stdout)
    }

    private static func runLiveChatRoundTrip(
        instanceID: String,
        promptText: String,
        expectedToken: String,
        cleanupSession: Bool,
        apiClient: HivraAPIClient,
        record: (String, Bool, String) -> Void
    ) async {
        // Poll credentials up to 60s in case of 202 warming
        var readyCreds: ChatCredentials?
        let credDeadline = Date().addingTimeInterval(60)
        var lastCredState = "none"
        pollLoop: while Date() < credDeadline {
            do {
                let res = try await apiClient.fetchMobileChatCredentials(instanceID: instanceID)
                switch res {
                case .ready(let creds):
                    readyCreds = creds
                case .pending(let p):
                    lastCredState = "202:\(p.reason ?? "pending")"
                    try? await Task.sleep(for: .milliseconds(max(2000, p.retryAfterMs)))
                case .notRunning(let status, let msg):
                    lastCredState = "400:\(status ?? "stopped"):\(msg)"
                    break pollLoop
                }
                if readyCreds != nil { break pollLoop }
            } catch {
                lastCredState = "err:\(error.localizedDescription)"
                break pollLoop
            }
        }

        guard let creds = readyCreds else {
            record("chat_credentials", false, lastCredState)
            return
        }
        record("chat_credentials", true, "host=\(creds.host) wsPath=\(creds.wsPath)")

        let socket = HivraGatewaySocket()
        let rawCounter = RawFrameLogger()
        await socket.setRawFrameObserver { raw in
            rawCounter.logSummary(raw)
        }

        let events = await socket.connect(credentials: creds)
        var sawGatewayReady = false
        var createdSessionID: String?
        var streamedText = ""
        var completedText = ""
        var sawComplete = false
        var wsError: String?

        let timeoutTask = Task {
            try? await Task.sleep(for: .seconds(45))
            await socket.disconnect()
        }

        for await event in events {
            switch event {
            case .gatewayReady:
                sawGatewayReady = true
                await socket.registerCapabilities(appVersion: "1.0.0-qa")
                do {
                    let list = try await socket.listSessions()
                    record("ws_session_list", true, "sessions=\(list.count)")
                } catch {
                    record("ws_session_list", false, error.localizedDescription)
                }
                do {
                    try await socket.createSession()
                    createdSessionID = await socket.currentSessionID()
                    record("ws_session_create", createdSessionID != nil, "sessionId=\(createdSessionID ?? "nil")")
                    try await socket.sendPrompt(promptText)
                } catch {
                    wsError = error.localizedDescription
                    await socket.disconnect()
                }
            case .messageDelta(let delta):
                streamedText += delta
            case .messageComplete(let text, _, _, _):
                if let text, !text.isEmpty { completedText = text }
                sawComplete = true
                if cleanupSession, let sid = createdSessionID {
                    try? await socket.deleteSession(sessionID: sid)
                }
                await socket.disconnect()
            case .error(let msg):
                wsError = msg
                await socket.disconnect()
            case .disconnected(let reason):
                if !sawComplete, wsError == nil {
                    wsError = reason
                }
            default:
                break
            }
        }
        timeoutTask.cancel()

        record("ws_gateway_ready", sawGatewayReady, sawGatewayReady ? "received gateway.ready" : "did not receive gateway.ready (\(wsError ?? "timeout"))")
        let finalReply = !streamedText.isEmpty ? streamedText : completedText
        let matched = sawComplete && finalReply.contains(expectedToken)
        record(
            "ws_live_chat_turn",
            matched,
            "complete=\(sawComplete) streamedLen=\(streamedText.count) replyPreview=\(finalReply.prefix(80)) err=\(wsError ?? "none")"
        )

        // Verify clean reconnect cycle (simulating foreground resume)
        let reconnectSocket = HivraGatewaySocket()
        let reconnEvents = await reconnectSocket.connect(credentials: creds)
        var reconnected = false
        let reconnTimeout = Task {
            try? await Task.sleep(for: .seconds(10))
            await reconnectSocket.disconnect()
        }
        for await ev in reconnEvents {
            if case .gatewayReady = ev {
                reconnected = true
                await reconnectSocket.disconnect()
            }
        }
        reconnTimeout.cancel()
        record("ws_foreground_reconnect", reconnected, reconnected ? "clean reconnect succeeded" : "reconnect timed out")
    }
}

private final class RawFrameLogger: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0

    func logSummary(_ raw: String) {
        lock.lock()
        count += 1
        let idx = count
        lock.unlock()
        guard idx <= 15 else { return }
        if let data = raw.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let method = (obj["method"] as? String) ?? "-"
            let hasID = obj["id"] != nil
            let params = obj["params"] as? [String: Any]
            let eventName = (params?["event"] as? String) ?? (params?["type"] as? String) ?? "-"
            let keys = obj.keys.sorted().joined(separator: ",")
            print("[HIVRA-WS-FRAME #\(idx)] keys=[\(keys)] method=\(method) event=\(eventName) hasId=\(hasID)")
            fflush(stdout)
        }
    }
}
#endif
