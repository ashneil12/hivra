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
            self.session = URLSession(configuration: config)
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
        guard let encodedID = instanceID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed), !encodedID.isEmpty else {
            throw HivraAPIError.badRequest("Invalid specialist id.")
        }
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
        guard let encodedID = instanceID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed), !encodedID.isEmpty else {
            throw HivraAPIError.badRequest("Invalid specialist id.")
        }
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

    public func deleteInstance(instanceID: String) async throws {
        guard let encodedID = instanceID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed), !encodedID.isEmpty else {
            throw HivraAPIError.badRequest("Invalid specialist id.")
        }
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
            if let payload = envelope.data {
                return payload
            }
            // Fallback in case an endpoint returns bare T on 200.
            return try decoder.decode(T.self, from: data)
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
        components.path = path.hasPrefix("/") ? path : "/\(path)"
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
