import Foundation
import XCTest
@testable import HivraIOSCore

final class APIModelDecodingTests: XCTestCase {
    func testDecodeMobilePersonaCatalog() throws {
        let json = """
        {
          "personas": [
            {
              "id": "atlas",
              "displayName": "Bea",
              "role": "Assistant",
              "pitch": "Clears your inbox and hands you a today plan",
              "emoji": "✨",
              "goal": "assist",
              "isCustom": false,
              "suggestedFirstTasks": [
                "Sort out my inbox and give me a plan for today"
              ]
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(MobilePersonaCatalogResponse.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.personas.count, 1)
        XCTAssertEqual(decoded.personas[0].id, "atlas")
        XCTAssertEqual(decoded.personas[0].displayName, "Bea")
        XCTAssertEqual(decoded.personas[0].suggestedFirstTasks.count, 1)
    }

    func testDecodeInstanceSummaryWithPendingPrompt() throws {
        let json = """
        [
          {
            "id": "inst-1",
            "name": "Bea",
            "status": "running",
            "provider": "venice",
            "created_at": "2026-11-30T10:00:00Z",
            "cpu_limit": 2,
            "ram_limit": 4096,
            "lifecycle_state": "running",
            "pendingPrompt": {
              "prompt_id": "call-1",
              "kind": "approval",
              "summary": "Send email to client",
              "command": "send_email --to client@example.com"
            }
          }
        ]
        """
        let items = try JSONDecoder().decode([AgentInstanceSummary].self, from: Data(json.utf8))
        XCTAssertEqual(items.count, 1)
        XCTAssertTrue(items[0].isRunning)
        XCTAssertTrue(items[0].needsAttention)
        XCTAssertEqual(items[0].consumerStatusLabel, "Needs your OK")
        XCTAssertEqual(items[0].pendingPrompt?.summary, "Send email to client")
    }

    func testBillingUsageEntitlementGate() throws {
        let activeApple = BillingUsageSnapshot(
            subscribed: true,
            plan: BillingPlanInfo(key: "operator", name: "Pro", source: "apple_iap", status: "active")
        )
        XCTAssertTrue(activeApple.canLaunchMobileSpecialist)
        XCTAssertTrue(activeApple.isAppleManagedSubscription)

        let trialingApple = BillingUsageSnapshot(
            subscribed: true,
            plan: BillingPlanInfo(key: "operator", name: "Pro", source: "apple_iap", status: "trialing")
        )
        XCTAssertFalse(trialingApple.canLaunchMobileSpecialist)

        let freeUser = BillingUsageSnapshot(subscribed: false, plan: nil)
        XCTAssertFalse(freeUser.canLaunchMobileSpecialist)
    }

    func testChatCredentialsBuildsWSSURL() {
        let creds = ChatCredentials(host: "box-123.hermesos.cloud", token: "secret-tok", wsPath: "/api/ws", sessionsPath: "/api/sessions")
        XCTAssertEqual(creds.webSocketURL?.absoluteString, "wss://box-123.hermesos.cloud/api/ws?token=secret-tok")
    }
}
