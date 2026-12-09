import Foundation
import XCTest
@testable import HivraIOSCore

final class Wave8RegressionTests: XCTestCase {
    func testHivraComputerAgentDecodesManageKey() throws {
        let raw = """
        {
          "id": "ag-1",
          "name": "Dev Box",
          "type": "claude-code",
          "status": "running",
          "manage": {
            "kind": "computer",
            "variant": "provider-vm",
            "power": {
              "start": { "state": "unavailable", "reason": "Already running" },
              "stop": { "state": "available" },
              "forceStop": { "state": "available" }
            },
            "resize": { "kind": "hetzner-server-type", "cap": { "state": "available" } }
          }
        }
        """
        let agent = try JSONDecoder().decode(HivraComputerAgent.self, from: Data(raw.utf8))
        XCTAssertNotNil(agent.manageCapabilities)
        XCTAssertEqual(agent.manageCapabilities?.power?.stop.isAvailable, true)
        XCTAssertEqual(agent.manageCapabilities?.power?.forceStop?.isAvailable, true)
        XCTAssertEqual(agent.manageCapabilities?.resize?.kind, "hetzner-server-type")
    }

    func testCatalogToolDecodesServerEnvObjects() throws {
        let raw = """
        {
          "supported": true,
          "tools": [
            {
              "id": "github",
              "name": "GitHub",
              "description": "Manage repos",
              "env": [
                {
                  "key": "GITHUB_TOKEN",
                  "label": "GitHub PAT",
                  "secret": true,
                  "required": true,
                  "placeholder": "ghp_..."
                },
                {
                  "key": "GITHUB_HOST",
                  "label": "Host",
                  "secret": false,
                  "required": false
                }
              ]
            }
          ]
        }
        """
        let resp = try JSONDecoder().decode(HivraToolsCatalogResponse.self, from: Data(raw.utf8))
        XCTAssertEqual(resp.tools.count, 1)
        let tool = resp.tools[0]
        XCTAssertEqual(tool.envKeys, ["GITHUB_TOKEN", "GITHUB_HOST"])
        XCTAssertEqual(tool.envFields.count, 2)
        XCTAssertTrue(tool.envFields[0].secret)
        XCTAssertTrue(tool.envFields[0].required)
        XCTAssertEqual(tool.envFields[0].placeholder, "ghp_...")
        XCTAssertFalse(tool.envFields[1].secret)
        XCTAssertFalse(tool.envFields[1].required)
    }

    func testChatCredentialsWebSocketURLSupportsHostWithPort() {
        let creds = ChatCredentials(host: "box.example.com:8443", token: "tok123")
        XCTAssertEqual(creds.webSocketURL?.absoluteString, "wss://box.example.com:8443/api/ws?token=tok123")
    }

    func testLaunchPollingPolicyFailsOnStoppedPausedDeleted() {
        for st in ["stopped", "paused", "deleted", "scheduled_for_deletion"] {
            let summary = AgentInstanceSummary(id: "i1", name: "Bot", status: st)
            if case .failed = LaunchPollingPolicy.stage(for: summary) {
                // expected
            } else {
                XCTFail("Expected .failed for status \(st)")
            }
        }
    }

    func testSandboxCommandTokenizerHandlesQuotesAndEscapes() throws {
        XCTAssertEqual(
            try SandboxCommandTokenizer.tokenize(#"sh -c "ls -la /workspace""#),
            ["sh", "-c", "ls -la /workspace"]
        )
        XCTAssertEqual(
            try SandboxCommandTokenizer.tokenize(#"python3 -c 'print("hi there")'"#),
            ["python3", "-c", #"print("hi there")"#]
        )
        XCTAssertThrowsError(try SandboxCommandTokenizer.tokenize(#"sh -c "unclosed"#))
    }

    func testAnySendableDoesNotTrapOnNonFiniteOrHugeDoubles() {
        XCTAssertNil(AnySendable.double(.infinity).intValue)
        XCTAssertNil(AnySendable.double(.nan).intValue)
        XCTAssertNil(AnySendable.double(1e25).intValue)
        let huge = AnySendable(any: NSNumber(value: 1e25))
        if case .double = huge {
            // expected
        } else {
            XCTFail("Expected huge NSNumber to stay .double without overflowing Int")
        }
    }

    func testGatewayFrameCodecPreservesStringAndIntServerRequestIDs() throws {
        let strRaw = GatewayFrameCodec.extractRawID(text: #"{"jsonrpc":"2.0","id":"0042","method":"approval"}"#)
        let strReply = try GatewayFrameCodec.encodeServerRequestResult(id: "0042", rawID: strRaw, result: ["choice": "once"])
        let strObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(strReply.utf8)) as? [String: Any])
        XCTAssertEqual(strObj["id"] as? String, "0042")

        let intRaw = GatewayFrameCodec.extractRawID(text: #"{"jsonrpc":"2.0","id":42,"method":"approval"}"#)
        let intReply = try GatewayFrameCodec.encodeServerRequestResult(id: "42", rawID: intRaw, result: ["choice": "once"])
        let intObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(intReply.utf8)) as? [String: Any])
        XCTAssertEqual(intObj["id"] as? Int, 42)
    }

    func testAPIClientDisablesCookiesAndSurfacesHTTP200SuccessFalse() async throws {
        let captured = LockedRequestBox()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Wave8MockURLProtocol.self]
        Wave8MockURLProtocol.handler = { req in
            captured.set(req)
            let data = Data(#"{"success":false,"error":"quota exceeded"}"#.utf8)
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, data)
        }
        defer { Wave8MockURLProtocol.handler = nil }

        let client = HivraAPIClient(
            environment: .canary,
            session: URLSession(configuration: config),
            tokenProvider: { "tok" }
        )
        do {
            _ = try await client.fetchBillingUsage()
            XCTFail("Expected serverError for HTTP 200 success:false")
        } catch let HivraAPIError.serverError(statusCode, message) {
            XCTAssertEqual(statusCode, 200)
            XCTAssertEqual(message, "quota exceeded")
        }
        XCTAssertEqual(captured.get()?.httpShouldHandleCookies, false)
    }

    func testWave24bChatCredentialsRejectsHostAndPathInjectionAndEmptyToken() {
        XCTAssertNil(ChatCredentials(host: "good@attacker.example", token: "tok").webSocketURL)
        XCTAssertNil(ChatCredentials(host: "box.example/hijack", token: "tok").webSocketURL)
        XCTAssertNil(ChatCredentials(host: "box.example?x=1", token: "tok").webSocketURL)
        XCTAssertNil(ChatCredentials(host: "box.example", token: "   ").webSocketURL)
        XCTAssertNil(ChatCredentials(host: "box.example", token: "tok", wsPath: "/api/../admin").webSocketURL)
        XCTAssertNil(ChatCredentials(host: "box.example", token: "tok", wsPath: "/api/ws?extra=1").webSocketURL)
        XCTAssertNotNil(ChatCredentials(host: "box.example", token: "tok", wsPath: "/api/ws").webSocketURL)
    }

    func testWave24bDeepLinkRouterRejectsUserPortAndDotDotSegments() {
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://user@chat/agent-1"))
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://chat:8080/agent-1"))
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://chat/foo/../agent-1"))
        XCTAssertEqual(DeepLinkRouter.parse(string: "hivra://chat/agent-1"), .chat(instanceID: "agent-1"))
    }

    func testWave24bAPIClientRejectsControlCharPathSegmentAndPreservesCancellation() async {
        let client = HivraAPIClient(environment: .canary, tokenProvider: { "tok" })
        do {
            _ = try await client.fetchInstanceDetail(id: "abc\ndef")
            XCTFail("Expected badRequest for control character in id")
        } catch let HivraAPIError.badRequest(msg) {
            XCTAssertTrue(msg.contains("Invalid"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        let cancelledTask = Task {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.protocolClasses = [Wave8MockURLProtocol.self]
            let c = HivraAPIClient(environment: .canary, session: URLSession(configuration: cfg), tokenProvider: {
                throw CancellationError()
            })
            return try await c.fetchBillingUsage()
        }
        cancelledTask.cancel()
        do {
            _ = try await cancelledTask.value
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // expected
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
    }
}

private final class LockedRequestBox: @unchecked Sendable {
    private let lock = NSLock()
    private var request: URLRequest?
    func set(_ r: URLRequest) { lock.lock(); request = r; lock.unlock() }
    func get() -> URLRequest? { lock.lock(); defer { lock.unlock() }; return request }
}

private final class Wave8MockURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (HTTPURLResponse, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let handler = Self.handler else { return }
        let (resp, data) = handler(request)
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
