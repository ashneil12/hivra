import Foundation
import XCTest
@testable import HivraIOSCore

final class HivraGatewaySocketTests: XCTestCase {
    func testParseEventEnvelopeMessageDelta() {
        let raw = """
        {"jsonrpc":"2.0","method":"event","params":{"event":"message.delta","session_id":"s1","payload":{"text":"Hello ","turn_id":"t1","segment":0,"offset":0}}}
        """
        let frame = GatewayFrameCodec.parse(text: raw)
        if case .event(let name, let sessionID, let payload) = frame {
            XCTAssertEqual(name, "message.delta")
            XCTAssertEqual(sessionID, "s1")
            XCTAssertEqual(payload["text"]?.stringValue, "Hello ")
            XCTAssertEqual(payload["turn_id"]?.stringValue, "t1")
        } else {
            XCTFail("Expected .event frame")
        }
    }

    func testParseServerRequestApproval() {
        let raw = """
        {"jsonrpc":"2.0","id":"req-99","method":"approval","params":{"session_id":"s1","request_id":"ap-1","command":"rm -rf /tmp/foo","description":"Delete temporary folder","choices":["once","session","deny"]}}
        """
        let frame = GatewayFrameCodec.parse(text: raw)
        if case .serverRequest(let id, let method, let params) = frame {
            XCTAssertEqual(id, "req-99")
            XCTAssertEqual(method, "approval")
            let prompt = GatewayFrameCodec.parseApprovalPrompt(rpcRequestID: id, params: params)
            XCTAssertEqual(prompt.requestID, "ap-1")
            XCTAssertEqual(prompt.command, "rm -rf /tmp/foo")
            XCTAssertEqual(prompt.choices, [.once, .session, .deny])
        } else {
            XCTFail("Expected .serverRequest frame")
        }
    }

    func testParseServerRequestClarify() {
        let raw = """
        {"jsonrpc":"2.0","id":42,"method":"clarify","params":{"session_id":"s1","questions":[{"qid":"q1","question":"Which tone?","choices":["Casual","Formal"],"multi_select":false}]}}
        """
        let frame = GatewayFrameCodec.parse(text: raw)
        if case .serverRequest(let id, let method, let params) = frame {
            XCTAssertEqual(id, "42")
            XCTAssertEqual(method, "clarify")
            let prompt = GatewayFrameCodec.parseClarifyPrompt(rpcRequestID: id, params: params)
            XCTAssertEqual(prompt.questions.count, 1)
            XCTAssertEqual(prompt.questions[0].choices, ["Casual", "Formal"])
        } else {
            XCTFail("Expected .serverRequest frame")
        }
    }

    func testEncodeServerRequestErrorReply() throws {
        let json = try GatewayFrameCodec.encodeServerRequestError(id: "req-7", code: -32601, message: "Unsupported")
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(obj["id"] as? String, "req-7")
        let err = try XCTUnwrap(obj["error"] as? [String: Any])
        XCTAssertEqual(err["code"] as? Int, -32601)
    }

    func testParseSessionSnapshotFiltersHiddenMessages() {
        let raw = """
        {"jsonrpc":"2.0","id":1,"result":{"session_id":"sess-42","status":"idle","messages":[{"role":"user","content":"hidden seed","display_kind":"hidden"},{"role":"user","content":"Hi Bea"},{"role":"assistant","content":"Hello! How can I help?"}]}}
        """
        let frame = GatewayFrameCodec.parse(text: raw)
        if case .response(_, let result, _) = frame, let result {
            let snapshot = GatewayFrameCodec.parseSessionSnapshot(result)
            XCTAssertEqual(snapshot.sessionID, "sess-42")
            XCTAssertEqual(snapshot.messages.count, 2)
            XCTAssertEqual(snapshot.messages[0].role, .user)
            XCTAssertEqual(snapshot.messages[1].text, "Hello! How can I help?")
            XCTAssertFalse(snapshot.isBusy)
        } else {
            XCTFail("Expected .response frame")
        }
    }
}
