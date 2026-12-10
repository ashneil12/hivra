import Foundation

public enum HivraAPIError: Error, LocalizedError, Sendable, Equatable {
    case unauthorized
    case subscriptionRequired(String)
    case conflict(String)
    case badRequest(String)
    case serverError(statusCode: Int, message: String)
    case decodingFailed(String)
    case network(String)

    public var errorDescription: String? {
        switch self {
        case .unauthorized:
            return "Your session expired. Please sign in again."
        case .subscriptionRequired(let message):
            return message
        case .conflict(let message):
            return message
        case .badRequest(let message):
            return message
        case .serverError(_, let message):
            return message
        case .decodingFailed(let message):
            return "Unexpected response from Hivra (\(message))."
        case .network(let message):
            return message
        }
    }
}

private struct APIEnvelope<T: Decodable>: Decodable {
    let success: Bool?
    let data: T?
    let error: String?
    let message: String?
    let code: String?
}

private struct APIErrorBody: Decodable {
    let error: String?
    let message: String?
    let code: String?
    let instanceStatus: String?
}

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

/// Actor-isolated REST client for the Hivra control plane (`canary.hermesos.cloud` / `hivra.cloud`).
public actor HivraAPIClient {
    public typealias TokenProvider = @Sendable () async throws -> String?

    private var environment: HivraEnvironment
    private let session: URLSession
    private let tokenProvider: TokenProvider
    private let decoder: JSONDecoder
    private let encoder: JSONEncoder

    public init(
        environment: HivraEnvironment = .defaultEnvironment,
        session: URLSession? = nil,
        tokenProvider: @escaping TokenProvider
    ) {
        self.environment = environment
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            config.waitsForConnectivity = true
            config.timeoutIntervalForResource = 180
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.httpCookieStorage = nil
            self.session = URLSession(configuration: config, delegate: NoRedirectSessionDelegate(), delegateQueue: nil)
        }
        self.tokenProvider = tokenProvider
        self.decoder = JSONDecoder()
        self.encoder = JSONEncoder()
    }

    public func setEnvironment(_ next: HivraEnvironment) {
        self.environment = next
    }

    public func currentEnvironment() -> HivraEnvironment {
        environment
    }

    /// Flushes stale keep-alive sockets after iOS resumes from background suspension.
    public func handleAppDidBecomeActive() async {
        await withCheckedContinuation { continuation in
            session.flush {
                continuation.resume()
            }
        }
    }

    // MARK: - Consumer Mobile Endpoints

    public func fetchPersonas() async throws -> [MobilePersona] {
        let result: MobilePersonaCatalogResponse = try await requestEnvelope(
            method: "GET",
            path: "/api/mobile/personas"
        )
        return result.personas
    }

    public func launchMobileSpecialist(_ payload: MobileLaunchRequest) async throws -> MobileLaunchResponse {
        try await requestEnvelope(
            method: "POST",
            path: "/api/mobile/launch",
            body: payload,
            timeout: 180
        )
    }

    public func fetchInstancesSummary() async throws -> [AgentInstanceSummary] {
        try await requestEnvelope(
            method: "GET",
            path: "/api/instances",
            queryItems: [URLQueryItem(name: "summary", value: "true")]
        )
    }

    public func fetchBillingUsage() async throws -> BillingUsageSnapshot {
        try await requestEnvelope(
            method: "GET",
            path: "/api/billing/usage"
        )
    }

    public func attachAppleIAP(signedTransaction: String) async throws -> AppleIAPAttachResponse {
        struct Payload: Encodable {
            let signedTransaction: String
        }
        return try await requestEnvelope(
            method: "POST",
            path: "/api/mobile/iap/attach",
            body: Payload(signedTransaction: signedTransaction)
        )
    }

    public func registerApnsPushToken(_ hexToken: String, environment apnsEnvironment: String) async throws {
        struct Payload: Encodable {
            let apnsDeviceToken: String
            let apnsEnvironment: String
            let platform: String
        }
        struct Ack: Decodable {
            let registered: Bool?
        }
        let _: Ack = try await requestEnvelope(
            method: "POST",
            path: "/api/mobile/push-tokens",
            body: Payload(
                apnsDeviceToken: hexToken,
                apnsEnvironment: apnsEnvironment,
                platform: "ios"
            )
        )
    }

    public func disableApnsPushToken(_ hexToken: String, environment apnsEnvironment: String) async throws {
        struct Payload: Encodable {
            let apnsDeviceToken: String
            let apnsEnvironment: String
        }
        struct Ack: Decodable {
            let disabled: Bool?
        }
        let _: Ack = try await requestEnvelope(
            method: "DELETE",
            path: "/api/mobile/push-tokens",
            body: Payload(apnsDeviceToken: hexToken, apnsEnvironment: apnsEnvironment)
        )
    }

    public func deleteAccount(confirmToken: String = HivraConstants.accountDeleteConfirmToken) async throws -> DeleteAccountResponse {
        struct Payload: Encodable {
            let confirm: String
        }
        return try await requestEnvelope(
            method: "DELETE",
            path: "/api/mobile/account",
            body: Payload(confirm: confirmToken),
            timeout: 180
        )
    }

    // MARK: - Chat Credentials (Bare JSON contract: 200 / 202 / 400)

    public func fetchMobileChatCredentials(instanceID: String) async throws -> ChatCredentialsResult {
        let encodedID = try encodedPathSegment(instanceID, label: "specialist")
        let request = try await buildRequest(
            method: "GET",
            path: "/api/instances/\(encodedID)/mobile-chat-credentials"
        )
        let (data, httpResponse) = try await perform(request)

        switch httpResponse.statusCode {
        case 200:
            do {
                let creds = try decoder.decode(ChatCredentials.self, from: data)
                return .ready(creds)
            } catch {
                throw HivraAPIError.decodingFailed(error.localizedDescription)
            }
        case 202:
            if let pending = try? decoder.decode(PendingChatCredentials.self, from: data) {
                return .pending(pending)
            }
            return .pending(PendingChatCredentials())
        case 400:
            let errBody = try? decoder.decode(APIErrorBody.self, from: data)
            return .notRunning(
                status: errBody?.instanceStatus,
                message: errBody?.error ?? "This specialist is currently asleep."
            )
        case 401:
            throw HivraAPIError.unauthorized
        default:
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    // MARK: - Instance Lifecycle & Power-User Endpoints

    public func performInstanceAction(instanceID: String, action: String) async throws {
        let encodedID = try encodedPathSegment(instanceID, label: "specialist")
        struct Payload: Encodable {
            let action: String
        }
        let request = try await buildRequest(
            method: "POST",
            path: "/api/instances/\(encodedID)",
            body: Payload(action: action),
            timeout: 120
        )
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    public func fetchHivraAgents() async throws -> [HivraComputerAgent] {
        let result: HivraAgentsListResponse = try await requestEnvelope(
            method: "GET",
            path: "/api/hivra/agents"
        )
        return result.agents
    }

    public func fetchHivraAgentDetail(id: String) async throws -> HivraComputerAgent {
        let encodedID = try encodedPathSegment(id, label: "computer")
        let result: HivraAgentDetailResponse = try await requestEnvelope(
            method: "GET",
            path: "/api/hivra/agents/\(encodedID)",
            timeout: 45
        )
        return result.agent
    }

    public func launchHivraAgent(_ payload: HivraAgentLaunchRequest) async throws -> HivraComputerAgent {
        let result: HivraAgentDetailResponse = try await requestEnvelope(
            method: "POST",
            path: "/api/hivra/agents",
            body: payload,
            timeout: 180
        )
        return result.agent
    }

    public func performHivraAgentAction(
        id: String,
        action: String,
        name: String? = nil,
        cpu: Double? = nil,
        ram: Int? = nil,
        snapshotId: String? = nil
    ) async throws {
        let encodedID = try encodedPathSegment(id, label: "computer")
        struct Payload: Encodable {
            let action: String
            let name: String?
            let cpu: Double?
            let ram: Int?
            let snapshotId: String?
        }
        let request = try await buildRequest(
            method: "POST",
            path: "/api/hivra/agents/\(encodedID)/action",
            body: Payload(action: action, name: name, cpu: cpu, ram: ram, snapshotId: snapshotId),
            timeout: 180
        )
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    public func deleteHivraAgent(id: String) async throws {
        let encodedID = try encodedPathSegment(id, label: "computer")
        let request = try await buildRequest(
            method: "DELETE",
            path: "/api/hivra/agents/\(encodedID)",
            timeout: 120
        )
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    public func fetchHivraAgentUsage(id: String, cached: Bool = false) async throws -> HivraComputerUsage {
        let encodedID = try encodedPathSegment(id, label: "computer")
        let query = cached ? [URLQueryItem(name: "cached", value: "1")] : []
        return try await requestEnvelope(
            method: "GET",
            path: "/api/hivra/agents/\(encodedID)/usage",
            queryItems: query,
            timeout: 30
        )
    }

    public func fetchHivraAgentEvents(id: String) async throws -> [HivraComputerEvent] {
        let encodedID = try encodedPathSegment(id, label: "computer")
        let result: HivraComputerEventsResponse = try await requestEnvelope(
            method: "GET",
            path: "/api/hivra/agents/\(encodedID)/events"
        )
        return result.events
    }

    public func fetchHivraAgentSnapshots(id: String) async throws -> HivraSnapshotsResponse {
        let encodedID = try encodedPathSegment(id, label: "computer")
        return try await requestEnvelope(
            method: "GET",
            path: "/api/hivra/agents/\(encodedID)/snapshots"
        )
    }

    public func fetchHivraAgentTools(id: String) async throws -> HivraToolsCatalogResponse {
        let encodedID = try encodedPathSegment(id, label: "computer")
        return try await requestEnvelope(
            method: "GET",
            path: "/api/hivra/agents/\(encodedID)/tools"
        )
    }

    public func installHivraAgentTool(id: String, toolID: String, env: [String: String] = [:]) async throws {
        let encodedID = try encodedPathSegment(id, label: "computer")
        struct ToolItem: Encodable {
            let id: String
            let env: [String: String]
        }
        struct Payload: Encodable {
            let tools: [ToolItem]
        }
        let request = try await buildRequest(
            method: "POST",
            path: "/api/hivra/agents/\(encodedID)/tools",
            body: Payload(tools: [ToolItem(id: toolID, env: env)]),
            timeout: 90
        )
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    public func execGvisorCommand(id: String, argv: [String]) async throws -> HivraGvisorExecResult {
        let encodedID = try encodedPathSegment(id, label: "computer")
        struct Payload: Encodable {
            let argv: [String]
        }
        let result: HivraGvisorExecEnvelope = try await requestEnvelope(
            method: "POST",
            path: "/api/hivra/agents/\(encodedID)/gvisor/exec",
            body: Payload(argv: argv),
            timeout: 60
        )
        return result.result
    }

    public func fetchInstanceDetail(id: String) async throws -> HermesInstanceDetail {
        let encodedID = try encodedPathSegment(id, label: "specialist")
        return try await requestEnvelope(
            method: "GET",
            path: "/api/instances/\(encodedID)",
            timeout: 45
        )
    }

    public func fetchInstanceConsoleOverview(id: String) async throws -> HermesConsoleOverview {
        let encodedID = try encodedPathSegment(id, label: "specialist")
        return try await requestEnvelope(
            method: "GET",
            path: "/api/instances/\(encodedID)/console/overview",
            timeout: 30
        )
    }

    public func fetchInstanceConsoleLogs(id: String) async throws -> HermesConsoleLogs {
        let encodedID = try encodedPathSegment(id, label: "specialist")
        return try await requestEnvelope(
            method: "GET",
            path: "/api/instances/\(encodedID)/console/logs",
            timeout: 30
        )
    }

    public func renameInstance(id: String, name: String) async throws -> String {
        let encodedID = try encodedPathSegment(id, label: "specialist")
        struct Payload: Encodable {
            let name: String
        }
        struct Ack: Decodable {
            let name: String
        }
        let ack: Ack = try await requestEnvelope(
            method: "PATCH",
            path: "/api/instances/\(encodedID)/rename",
            body: Payload(name: name)
        )
        return ack.name
    }

    public func syncInstanceResourceTier(id: String) async throws {
        let encodedID = try encodedPathSegment(id, label: "specialist")
        let request = try await buildRequest(
            method: "POST",
            path: "/api/instances/\(encodedID)/resize",
            timeout: 120
        )
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    public func deleteInstance(instanceID: String) async throws {
        let encodedID = try encodedPathSegment(instanceID, label: "specialist")
        struct Payload: Encodable {
            let confirmation: String
        }
        let request = try await buildRequest(
            method: "DELETE",
            path: "/api/instances/\(encodedID)",
            body: Payload(confirmation: instanceID),
            timeout: 180
        )
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
    }

    private static let unreservedPathSegmentCharacters = CharacterSet(
        charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"
    )

    private func encodedPathSegment(_ raw: String, label: String) throws -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed != ".",
              !trimmed.contains(".."),
              !trimmed.contains("/"),
              !trimmed.contains("\\"),
              !trimmed.contains("?"),
              !trimmed.contains("#"),
              !trimmed.contains("%"),
              trimmed.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7F }),
              let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: Self.unreservedPathSegmentCharacters),
              !encoded.isEmpty else {
            throw HivraAPIError.badRequest("Invalid \(label) id.")
        }
        return encoded
    }

    // MARK: - Core Request Pipeline

    private func requestEnvelope<T: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        timeout: TimeInterval = 30
    ) async throws -> T {
        let request = try await buildRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            timeout: timeout
        )
        return try await decodeEnvelope(from: request)
    }

    private func requestEnvelope<Body: Encodable, T: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Body,
        timeout: TimeInterval = 30
    ) async throws -> T {
        let request = try await buildRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            body: body,
            timeout: timeout
        )
        return try await decodeEnvelope(from: request)
    }

    private func decodeEnvelope<T: Decodable>(from request: URLRequest) async throws -> T {
        let (data, httpResponse) = try await perform(request)
        guard (200 ..< 300).contains(httpResponse.statusCode) else {
            throw mapErrorResponse(httpResponse: httpResponse, data: data)
        }
        do {
            let envelope = try decoder.decode(APIEnvelope<T>.self, from: data)
            if envelope.success == false {
                throw HivraAPIError.serverError(
                    statusCode: httpResponse.statusCode,
                    message: envelope.error ?? envelope.message ?? "Request failed."
                )
            }
            if let payload = envelope.data {
                return payload
            }
            // Fallback in case an endpoint returns bare T on 200.
            return try decoder.decode(T.self, from: data)
        } catch let apiError as HivraAPIError {
            throw apiError
        } catch {
            throw HivraAPIError.decodingFailed(error.localizedDescription)
        }
    }

    private func buildRequest(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        timeout: TimeInterval = 30
    ) async throws -> URLRequest {
        let url = try buildURL(path: path, queryItems: queryItems)
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("HivraIOS/1.0", forHTTPHeaderField: "User-Agent")
        if let token = try await tokenProvider(), !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    private func buildRequest<Body: Encodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Body,
        timeout: TimeInterval = 30
    ) async throws -> URLRequest {
        var request = try await buildRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            timeout: timeout
        )
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try encoder.encode(body)
        return request
    }

    private func buildURL(path: String, queryItems: [URLQueryItem]) throws -> URL {
        guard var components = URLComponents(url: environment.baseURL, resolvingAgainstBaseURL: false) else {
            throw HivraAPIError.badRequest("Invalid Hivra base URL.")
        }
        components.percentEncodedPath = path.hasPrefix("/") ? path : "/\(path)"
        if !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url else {
            throw HivraAPIError.badRequest("Could not build URL for \(path).")
        }
        return url
    }

    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let isIdempotentRead = (request.httpMethod ?? "GET").uppercased() == "GET"

        func executeOnce() async throws -> (Data, HTTPURLResponse) {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw HivraAPIError.network("Invalid server response.")
            }
            return (data, http)
        }

        do {
            return try await executeOnce()
        } catch let urlError as URLError where isIdempotentRead && urlError.code == .networkConnectionLost {
            // iOS tears down pooled keep-alive sockets on background suspension (-1005).
            // Safe GET reads get one fresh-connection attempt; mutations never auto-retry.
            do {
                return try await executeOnce()
            } catch {
                throw HivraAPIError.network(error.localizedDescription)
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlError as URLError where urlError.code == .cancelled {
            throw CancellationError()
        } catch let apiError as HivraAPIError {
            throw apiError
        } catch {
            throw HivraAPIError.network(error.localizedDescription)
        }
    }

    private func mapErrorResponse(httpResponse: HTTPURLResponse, data: Data) -> HivraAPIError {
        let statusCode = httpResponse.statusCode
        // Clerk's `auth.protect()` middleware answers protected API routes (e.g. /api/instances)
        // with HTTP 404 HTML + `x-clerk-auth-status: signed-out` when the session is absent/expired.
        if let clerkStatus = httpResponse.value(forHTTPHeaderField: "x-clerk-auth-status")?.lowercased(),
           clerkStatus == "signed-out" {
            return .unauthorized
        }
        let parsed = try? decoder.decode(APIErrorBody.self, from: data)
        let message = parsed?.error ?? parsed?.message ?? "Request failed (HTTP \(statusCode))."
        switch statusCode {
        case 401:
            return .unauthorized
        case 402:
            return .subscriptionRequired(message)
        case 409:
            return .conflict(message)
        case 400, 422:
            return .badRequest(message)
        default:
            return .serverError(statusCode: statusCode, message: message)
        }
    }
}
