import Foundation
import XCTest
@testable import HivraIOSCore

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

final class HivraAPIClientTests: XCTestCase {
    private func makeClient(
        handler: @escaping (URLRequest) throws -> (HTTPURLResponse, Data)
    ) -> HivraAPIClient {
        MockURLProtocol.handler = handler
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let session = URLSession(configuration: config)
        return HivraAPIClient(environment: .canary, session: session) {
            "clerk-jwt-token"
        }
    }

    func testFetchChatCredentials200BareJSON() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer clerk-jwt-token")
            XCTAssertEqual(request.url?.path, "/api/instances/inst-1/mobile-chat-credentials")
            let body = """
            {"host":"box.hermesos.cloud","token":"api-key","wsPath":"/api/ws","sessionsPath":"/api/sessions"}
            """
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(body.utf8))
        }

        let result = try await client.fetchMobileChatCredentials(instanceID: "inst-1")
        if case .ready(let creds) = result {
            XCTAssertEqual(creds.host, "box.hermesos.cloud")
            XCTAssertEqual(creds.token, "api-key")
        } else {
            XCTFail("Expected .ready credentials")
        }
    }

    func testFetchChatCredentials202Pending() async throws {
        let client = makeClient { request in
            let body = """
            {"kind":"pending","reason":"chat_lane_not_ready","instanceStatus":"provisioning","retryAfterMs":4000,"message":"Still warming up"}
            """
            let response = HTTPURLResponse(url: request.url!, statusCode: 202, httpVersion: nil, headerFields: nil)!
            return (response, Data(body.utf8))
        }

        let result = try await client.fetchMobileChatCredentials(instanceID: "inst-1")
        if case .pending(let pending) = result {
            XCTAssertEqual(pending.retryAfterMs, 4000)
            XCTAssertEqual(pending.reason, "chat_lane_not_ready")
        } else {
            XCTFail("Expected .pending credentials")
        }
    }

    func testMobileLaunchReturns402SubscriptionRequired() async {
        let client = makeClient { request in
            let body = """
            {"success":false,"error":"A subscription is required to launch your agent.","code":"subscription_required"}
            """
            let response = HTTPURLResponse(url: request.url!, statusCode: 402, httpVersion: nil, headerFields: nil)!
            return (response, Data(body.utf8))
        }

        do {
            _ = try await client.launchMobileSpecialist(MobileLaunchRequest(personaId: "atlas", agentName: "Bea"))
            XCTFail("Expected subscriptionRequired error")
        } catch let error as HivraAPIError {
            if case .subscriptionRequired = error {
                // pass
            } else {
                XCTFail("Unexpected error: \(error)")
            }
        } catch {
            XCTFail("Unexpected error type: \(error)")
        }
    }

    func testAttachAppleIAP409Conflict() async {
        let client = makeClient { request in
            let body = """
            {"success":false,"error":"This subscription is linked to a different account"}
            """
            let response = HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!
            return (response, Data(body.utf8))
        }

        do {
            _ = try await client.attachAppleIAP(signedTransaction: "jws-payload")
            XCTFail("Expected conflict error")
        } catch let error as HivraAPIError {
            if case .conflict(let msg) = error {
                XCTAssertTrue(msg.contains("different account"))
            } else {
                XCTFail("Unexpected error: \(error)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    func testDeleteAccountUnwrapsNote() async throws {
        let client = makeClient { request in
            XCTAssertEqual(request.httpMethod, "DELETE")
            XCTAssertEqual(request.url?.path, "/api/mobile/account")
            let body = """
            {"success":true,"data":{"accountDeleted":true,"deletedInstanceCount":1,"note":"Cancel in iOS Settings."}}
            """
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(body.utf8))
        }

        let res = try await client.deleteAccount()
        XCTAssertTrue(res.accountDeleted)
        XCTAssertEqual(res.note, "Cancel in iOS Settings.")
    }

    func testGetRecoversOnceFromStaleSocketNetworkConnectionLost() async throws {
        var attempts = 0
        let client = makeClient { request in
            attempts += 1
            if attempts == 1 {
                throw URLError(.networkConnectionLost)
            }
            let body = """
            {"success":true,"data":{"personas":[]}}
            """
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (response, Data(body.utf8))
        }

        let personas = try await client.fetchPersonas()
        XCTAssertEqual(personas, [])
        XCTAssertEqual(attempts, 2)
    }

    func testPostDoesNotRetryOnNetworkConnectionLost() async {
        var attempts = 0
        let client = makeClient { _ in
            attempts += 1
            throw URLError(.networkConnectionLost)
        }

        do {
            _ = try await client.launchMobileSpecialist(MobileLaunchRequest(personaId: "atlas", agentName: "Bea"))
            XCTFail("Expected network error")
        } catch let error as HivraAPIError {
            if case .network = error {
                XCTAssertEqual(attempts, 1)
            } else {
                XCTFail("Unexpected error: \(error)")
            }
        } catch {
            XCTFail("Unexpected error type: \(error)")
        }
    }

    func testClerk404SignedOutHeaderMapsToUnauthorized() async {
        let client = makeClient { request in
            let response = HTTPURLResponse(
                url: request.url!,
                statusCode: 404,
                httpVersion: nil,
                headerFields: [
                    "Content-Type": "text/html; charset=utf-8",
                    "x-clerk-auth-status": "signed-out",
                ]
            )!
            return (response, Data("<!DOCTYPE html><html>404</html>".utf8))
        }

        do {
            _ = try await client.fetchInstancesSummary()
            XCTFail("Expected unauthorized error")
        } catch let error as HivraAPIError {
            XCTAssertEqual(error, .unauthorized)
        } catch {
            XCTFail("Unexpected error type: \(error)")
        }
    }

    func testWave3APathTraversalRejectedAndNonFiniteMetricsSafe() async {
        let client = makeClient { request in
            XCTFail("Should never dispatch traversal request: \(request.url?.absoluteString ?? "")")
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data())
        }

        do {
            _ = try await client.fetchMobileChatCredentials(instanceID: "../admin")
            XCTFail("Expected badRequest for path traversal")
        } catch let error as HivraAPIError {
            if case .badRequest = error {
                // expected
            } else {
                XCTFail("Expected badRequest, got \(error)")
            }
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // Non-finite doubles must never fatal-crash Int(...) conversion
        XCTAssertEqual(HivraComputerUsage.formatGb(.nan), "0")
        XCTAssertEqual(HivraComputerUsage.formatGb(.infinity), "0")
        XCTAssertEqual(HivraComputerUsage.formatUptime(.nan), "< 1m")
        XCTAssertEqual(HivraComputerUsage.formatUptime(.infinity), "< 1m")
    }
}
