import Foundation
import Network
import XCTest
@testable import HivraIOSCore

/// Real end-to-end loopback WebSocket server exercising `HivraGatewaySocket` over `URLSessionWebSocketTask`.
final class HivraGatewaySocketIntegrationTests: XCTestCase {
    private final class LoopbackGatewayServer: @unchecked Sendable {
        let listener: NWListener
        let queue = DispatchQueue(label: "hivra.test.ws.server")
        var connection: NWConnection?
        var receivedFrames: [[String: Any]] = []
        var hasStarted = false
        let lock = NSLock()

        init() throws {
            let wsOptions = NWProtocolWebSocket.Options()
            wsOptions.autoReplyPing = true
            let tcpOptions = NWProtocolTCP.Options()
            let params = NWParameters(tls: nil, tcp: tcpOptions)
            params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
            listener = try NWListener(using: params, on: .any)
        }

        func start() async throws -> UInt16 {
            try await withCheckedThrowingContinuation { cont in
                listener.stateUpdateHandler = { [weak self] state in
                    guard let self else { return }
                    switch state {
                    case .ready:
                        if !self.hasStarted, let port = self.listener.port?.rawValue {
                            self.hasStarted = true
                            cont.resume(returning: port)
                        }
                    case .failed(let error):
                        if !self.hasStarted {
                            self.hasStarted = true
                            cont.resume(throwing: error)
                        }
                    default:
                        break
                    }
                }
                listener.newConnectionHandler = { [weak self] conn in
                    self?.handleConnection(conn)
                }
                listener.start(queue: queue)
            }
        }

        func stop() {
            connection?.cancel()
            listener.cancel()
        }

        private func handleConnection(_ conn: NWConnection) {
            self.connection = conn
            conn.stateUpdateHandler = { [weak self] state in
                if case .ready = state {
                    self?.sendJSON([
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": [
                            "event": "gateway.ready",
                            "payload": ["change_events": true, "replay_epoch": "ep-1"],
                        ],
                    ])
                    self?.receiveNext(on: conn)
                }
            }
            conn.start(queue: queue)
        }

        private func receiveNext(on conn: NWConnection) {
            conn.receiveMessage { [weak self] data, _, _, error in
                guard let self, error == nil else { return }
                if let data,
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                    self.lock.lock()
                    self.receivedFrames.append(obj)
                    self.lock.unlock()
                    self.handleIncoming(obj)
                }
                self.receiveNext(on: conn)
            }
        }

        private func handleIncoming(_ obj: [String: Any]) {
            guard let method = obj["method"] as? String else {
                // Response to a server->client request (approval/clarify/unsupported)
                if let id = obj["id"] as? String, id == "srv-approval-1" {
                    // After approval is answered, send a clarify prompt
                    sendJSON([
                        "jsonrpc": "2.0",
                        "id": "srv-clarify-1",
                        "method": "clarify",
                        "params": [
                            "session_id": "sess-live-1",
                            "questions": [
                                ["qid": "q1", "question": "Priority?", "choices": ["High", "Low"], "multi_select": false],
                            ],
                        ],
                    ])
                } else if let id = obj["id"] as? String, id == "srv-clarify-1" {
                    // Send an unsupported server request to verify automatic -32601 reply
                    sendJSON([
                        "jsonrpc": "2.0",
                        "id": "srv-unsupported-1",
                        "method": "desktop.screenshot",
                        "params": ["session_id": "sess-live-1"],
                    ])
                } else if let id = obj["id"] as? String, id == "srv-unsupported-1" {
                    // Complete the turn
                    sendJSON([
                        "jsonrpc": "2.0",
                        "method": "event",
                        "params": [
                            "event": "message.complete",
                            "session_id": "sess-live-1",
                            "payload": ["text": "Morning plan ready.", "response_reused": true],
                        ],
                    ])
                }
                return
            }

            let id = obj["id"] ?? 0
            switch method {
            case "client.capabilities":
                sendJSON([
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": ["server_requests": ["approval", "clarify"]],
                ])

            case "session.most_recent":
                sendJSON([
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": [
                        "session_id": "sess-live-1",
                        "status": "idle",
                        "messages": [
                            ["id": "m1", "role": "assistant", "content": "Welcome back."],
                        ],
                    ],
                ])

            case "prompt.submit":
                sendJSON([
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": ["status": "streaming", "user_row_id": 10],
                ])
                // Stream message start, delta, duplicate delta (must dedup), tool lifecycle, and approval request
                sendJSON([
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": ["event": "message.start", "session_id": "sess-live-1", "payload": [:]],
                ])
                sendJSON([
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": [
                        "event": "message.delta",
                        "session_id": "sess-live-1",
                        "payload": ["text": "Morning ", "turn_id": "t1", "segment": 0, "offset": 0],
                    ],
                ])
                // Duplicate chunk with identical (turn_id, segment, offset) must be dropped!
                sendJSON([
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": [
                        "event": "message.delta",
                        "session_id": "sess-live-1",
                        "payload": ["text": "Morning ", "turn_id": "t1", "segment": 0, "offset": 0],
                    ],
                ])
                sendJSON([
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": [
                        "event": "message.delta",
                        "session_id": "sess-live-1",
                        "payload": ["text": "plan ready.", "turn_id": "t1", "segment": 0, "offset": 8],
                    ],
                ])
                sendJSON([
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": [
                        "event": "tool.start",
                        "session_id": "sess-live-1",
                        "payload": ["tool_id": "tool-1", "name": "web_search", "preview": "calendar"],
                    ],
                ])
                sendJSON([
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": [
                        "event": "tool.complete",
                        "session_id": "sess-live-1",
                        "payload": ["tool_id": "tool-1", "name": "web_search", "summary": "3 meetings", "duration_s": 0.4],
                    ],
                ])
                sendJSON([
                    "jsonrpc": "2.0",
                    "id": "srv-approval-1",
                    "method": "approval",
                    "params": [
                        "session_id": "sess-live-1",
                        "request_id": "ap-9",
                        "command": "send_brief --today",
                        "description": "Send your morning brief",
                        "choices": ["once", "deny"],
                    ],
                ])

            default:
                sendJSON(["jsonrpc": "2.0", "id": id, "result": [:]])
            }
        }

        private func sendJSON(_ obj: [String: Any]) {
            guard let conn = connection,
                  let data = try? JSONSerialization.data(withJSONObject: obj)
            else { return }
            let meta = NWProtocolWebSocket.Metadata(opcode: .text)
            let context = NWConnection.ContentContext(identifier: "ws-text", metadata: [meta])
            conn.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
        }

        func snapshotFrames() -> [[String: Any]] {
            lock.lock()
            defer { lock.unlock() }
            return receivedFrames
        }
    }

    func testFullLiveWebSocketTurnWithDedupToolsApprovalClarifyAndFallback() async throws {
        let server = try LoopbackGatewayServer()
        let port = try await server.start()
        defer { server.stop() }

        let socket = HivraGatewaySocket()
        let url = URL(string: "ws://127.0.0.1:\(port)/api/ws?token=test-token")!
        let events = await socket.connect(url: url)

        var accumulatedText = ""
        var sawToolStart = false
        var sawToolComplete = false
        var sawComplete = false
        var restoredMessages: [ChatMessage] = []

        for await event in events {
            switch event {
            case .gatewayReady:
                await socket.registerCapabilities(appVersion: "1.0.0")
                try await socket.openOrResumeMostRecentSession()
            case .sessionReady(_, let messages, _):
                restoredMessages = messages
                try await socket.sendPrompt("Plan my day")
            case .messageDelta(let text):
                accumulatedText += text
            case .toolStart(let tool):
                XCTAssertEqual(tool.name, "web_search")
                sawToolStart = true
            case .toolComplete(let toolID, _, let summary, _):
                XCTAssertEqual(toolID, "tool-1")
                XCTAssertEqual(summary, "3 meetings")
                sawToolComplete = true
            case .approvalRequest(let prompt):
                XCTAssertEqual(prompt.requestID, "ap-9")
                try await socket.respondToApproval(prompt: prompt, choice: .once)
            case .clarifyRequest(let prompt):
                XCTAssertEqual(prompt.questions.count, 1)
                try await socket.respondToClarify(prompt: prompt, answers: ["q1": "High"])
            case .messageComplete:
                sawComplete = true
                await socket.disconnect()
            default:
                break
            }
        }

        XCTAssertEqual(restoredMessages.count, 1)
        XCTAssertEqual(restoredMessages.first?.text, "Welcome back.")
        XCTAssertEqual(accumulatedText, "Morning plan ready.", "Duplicate (turn_id, segment, offset) delta must be deduplicated")
        XCTAssertTrue(sawToolStart)
        XCTAssertTrue(sawToolComplete)
        XCTAssertTrue(sawComplete)

        // Verify server received the automatic -32601 error for unsupported desktop.screenshot request
        let frames = server.snapshotFrames()
        let unsupportedReply = frames.first { ($0["id"] as? String) == "srv-unsupported-1" }
        let errObj = try XCTUnwrap(unsupportedReply?["error"] as? [String: Any])
        XCTAssertEqual(errObj["code"] as? Int, -32601)
    }
}
