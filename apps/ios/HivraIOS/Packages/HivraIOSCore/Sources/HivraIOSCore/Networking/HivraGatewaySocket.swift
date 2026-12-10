import Foundation

/// High-level events emitted by `HivraGatewaySocket` to SwiftUI chat models.
public enum GatewayEvent: Sendable {
    case connected
    case disconnected(String?)
    case gatewayReady
    case sessionReady(sessionID: String, messages: [ChatMessage], isBusy: Bool)
    case sessionsListed([ChatSessionSummary])
    case messageStart(sessionID: String?)
    case messageDelta(text: String)
    case reasoningDelta(text: String)
    case messageComplete(text: String?, reasoning: String?, warning: String?, responseReused: Bool)
    case toolStart(ChatToolCall)
    case toolComplete(toolID: String, name: String, summary: String?, durationSeconds: Double?)
    case statusUpdate(String)
    case sessionTitleUpdated(String)
    case approvalRequest(ApprovalPrompt)
    case approvalCancelled(requestID: String?)
    case clarifyRequest(ClarifyPrompt)
    case error(String)
}

/// Pure, testable JSON-RPC 2.0 frame parser for `NousResearch/hermes-agent` `tui_gateway`.
public enum GatewayFrameCodec {
    public struct DeduplicationKey: Hashable, Sendable {
        public let turnID: String
        public let segment: Int
        public let offset: Int

        public init(turnID: String, segment: Int, offset: Int) {
            self.turnID = turnID
            self.segment = segment
            self.offset = offset
        }
    }

    public enum ParsedFrame: Sendable {
        case response(id: String, result: [String: AnySendable]?, errorMessage: String?)
        case serverRequest(id: String, method: String, params: [String: AnySendable])
        case event(name: String, sessionID: String?, payload: [String: AnySendable])
        case ignored
    }

    public static func encodeRequest(
        id: Int,
        method: String,
        params: [String: Any]
    ) throws -> String {
        let frame: [String: Any] = [
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        ]
        let data = try JSONSerialization.data(withJSONObject: frame, options: [])
        return String(decoding: data, as: UTF8.self)
    }

    private static func jsonRPCIDValue(id: String, rawID: AnySendable?) -> Any {
        if let rawID {
            switch rawID {
            case .string(let s): return s
            case .int(let i): return i
            default: break
            }
        }
        return id
    }

    public static func extractRawID(text: String) -> AnySendable? {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let raw = object["id"]
        else {
            return nil
        }
        return AnySendable(any: raw)
    }

    public static func encodeServerRequestResult(
        id: String,
        rawID: AnySendable? = nil,
        result: [String: Any]
    ) throws -> String {
        let frame: [String: Any] = [
            "jsonrpc": "2.0",
            "id": jsonRPCIDValue(id: id, rawID: rawID),
            "result": result,
        ]
        let data = try JSONSerialization.data(withJSONObject: frame, options: [])
        return String(decoding: data, as: UTF8.self)
    }

    public static func encodeServerRequestError(
        id: String,
        rawID: AnySendable? = nil,
        code: Int,
        message: String
    ) throws -> String {
        let frame: [String: Any] = [
            "jsonrpc": "2.0",
            "id": jsonRPCIDValue(id: id, rawID: rawID),
            "error": [
                "code": code,
                "message": message,
            ],
        ]
        let data = try JSONSerialization.data(withJSONObject: frame, options: [])
        return String(decoding: data, as: UTF8.self)
    }

    public static func parse(text: String) -> ParsedFrame {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return .ignored
        }

        let idString = stringifyID(object["id"])
        let method = object["method"] as? String

        // Server -> client request (has BOTH id and method)
        if let idString, let method {
            let rawParams = (object["params"] as? [String: Any]) ?? [:]
            return .serverRequest(id: idString, method: method, params: wrapDict(rawParams))
        }

        // Response to a client request (has id, no method)
        if let idString {
            if let errorDict = object["error"] as? [String: Any] {
                let message = (errorDict["message"] as? String) ?? "Request failed"
                return .response(id: idString, result: nil, errorMessage: message)
            }
            let resultDict = (object["result"] as? [String: Any]) ?? [:]
            return .response(id: idString, result: wrapDict(resultDict), errorMessage: nil)
        }

        // Notification / Event (has method, no id)
        if let method {
            let params = (object["params"] as? [String: Any]) ?? [:]
            if method == "event" {
                let eventName =
                    (params["event"] as? String) ??
                    (params["type"] as? String) ??
                    ""
                guard !eventName.isEmpty else { return .ignored }
                let sessionID = params["session_id"] as? String
                let payload = (params["payload"] as? [String: Any]) ?? params
                return .event(name: eventName, sessionID: sessionID, payload: wrapDict(payload))
            } else {
                let sessionID = params["session_id"] as? String
                let payload = (params["payload"] as? [String: Any]) ?? params
                return .event(name: method, sessionID: sessionID, payload: wrapDict(payload))
            }
        }

        return .ignored
    }

    public static func parseApprovalPrompt(
        rpcRequestID: String,
        params: [String: AnySendable]
    ) -> ApprovalPrompt {
        let sessionID = params["session_id"]?.stringValue ?? ""
        let requestID = params["request_id"]?.stringValue ?? rpcRequestID
        let kind = params["kind"]?.stringValue ?? "command"
        let command = params["command"]?.stringValue ?? ""
        let description = params["description"]?.stringValue ?? ""
        let risk = params["risk"]?.stringValue
        let path = params["path"]?.stringValue
        let host = params["host"]?.stringValue ?? params["label"]?.stringValue
        let rawChoices = params["choices"]?.arrayValue?.compactMap { $0.stringValue }.compactMap(ApprovalChoice.init(rawValue:)) ?? []

        return ApprovalPrompt(
            rpcRequestID: rpcRequestID,
            sessionID: sessionID,
            requestID: requestID,
            kind: kind,
            command: command,
            description: description,
            risk: risk,
            path: path,
            host: host,
            choices: rawChoices
        )
    }

    public static func parseClarifyPrompt(
        rpcRequestID: String,
        params: [String: AnySendable]
    ) -> ClarifyPrompt {
        let sessionID = params["session_id"]?.stringValue ?? ""
        let rawQuestions = params["questions"]?.arrayValue ?? []
        let questions: [ClarifyQuestionItem] = rawQuestions.compactMap { entry in
            guard let dict = entry.dictValue,
                  let qid = dict["qid"]?.stringValue,
                  let question = dict["question"]?.stringValue
            else { return nil }
            let choices = dict["choices"]?.arrayValue?.compactMap { $0.stringValue } ?? []
            let multiSelect = dict["multi_select"]?.boolValue ?? false
            return ClarifyQuestionItem(qid: qid, question: question, choices: choices, multiSelect: multiSelect)
        }
        return ClarifyPrompt(rpcRequestID: rpcRequestID, sessionID: sessionID, questions: questions)
    }

    public static func parseSessionSnapshot(_ result: [String: AnySendable]) -> (sessionID: String, messages: [ChatMessage], isBusy: Bool) {
        let sessionID = result["session_id"]?.stringValue ?? ""
        let rawMessages = result["messages"]?.arrayValue ?? []
        var parsed: [ChatMessage] = []
        for entry in rawMessages {
            guard let dict = entry.dictValue else { continue }
            let displayKind = dict["display_kind"]?.stringValue
            if displayKind == "hidden" { continue }
            let rawRole = (dict["role"]?.stringValue ?? "").lowercased()
            let role: ChatRole
            switch rawRole {
            case "user": role = .user
            case "assistant": role = .assistant
            default: continue
            }
            let content = dict["content"]?.stringValue ?? dict["text"]?.stringValue ?? ""
            if content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            let id = dict["id"]?.stringValue ?? dict["_row_id"]?.stringValue ?? UUID().uuidString
            parsed.append(ChatMessage(id: id, role: role, text: content))
        }
        let status = (result["status"]?.stringValue ?? "").lowercased()
        let isBusy = (result["running"]?.boolValue ?? false) || status == "working" || status == "streaming"
        return (sessionID, parsed, isBusy)
    }

    public static func parseSessionList(_ result: [String: AnySendable]) -> [ChatSessionSummary] {
        let rows = result["sessions"]?.arrayValue ?? []
        return rows.compactMap { entry in
            guard let dict = entry.dictValue,
                  let id = dict["id"]?.stringValue
            else { return nil }
            let title = dict["title"]?.stringValue ?? ""
            let preview = dict["preview"]?.stringValue ?? ""
            let startedAt = dict["started_at"]?.doubleValue ?? 0
            let count = dict["message_count"]?.intValue ?? 0
            return ChatSessionSummary(
                id: id,
                title: title.isEmpty ? "Conversation" : title,
                preview: preview,
                startedAt: startedAt,
                messageCount: count
            )
        }
    }

    private static func stringifyID(_ raw: Any?) -> String? {
        if let str = raw as? String { return str }
        if let num = raw as? Int { return String(num) }
        if let num = raw as? NSNumber { return num.stringValue }
        return nil
    }

    static func wrapDict(_ raw: [String: Any]) -> [String: AnySendable] {
        raw.mapValues(AnySendable.init(any:))
    }
}

/// Minimal `Sendable` wrapper for dynamic JSON-RPC dictionaries.
public enum AnySendable: Sendable, Equatable {
    case string(String)
    case int(Int)
    case double(Double)
    case bool(Bool)
    case array([AnySendable])
    case object([String: AnySendable])
    case null

    public init(any value: Any) {
        switch value {
        case let v as String:
            self = .string(v)
        case let v as NSNumber:
            // Must check NSNumber before Swift Bool/Int because JSONSerialization
            // bridges NSNumber(0)/NSNumber(1) to Bool in `as Bool` casts.
            if CFGetTypeID(v) == CFBooleanGetTypeID() {
                self = .bool(v.boolValue)
            } else {
                let d = v.doubleValue
                if d.isFinite && floor(d) == d && d >= Double(Int.min) && d < Double(Int.max) {
                    self = .int(v.intValue)
                } else {
                    self = .double(d)
                }
            }
        case let v as Bool:
            self = .bool(v)
        case let v as Int:
            self = .int(v)
        case let v as Double:
            self = .double(v)
        case let v as [Any]:
            self = .array(v.map(AnySendable.init(any:)))
        case let v as [String: Any]:
            self = .object(v.mapValues(AnySendable.init(any:)))
        default:
            self = .null
        }
    }

    public var stringValue: String? {
        if case .string(let s) = self { return s }
        if case .int(let i) = self { return String(i) }
        return nil
    }

    public var intValue: Int? {
        if case .int(let i) = self { return i }
        if case .double(let d) = self,
           d.isFinite,
           d >= Double(Int.min),
           d < Double(Int.max) {
            return Int(d)
        }
        return nil
    }

    public var doubleValue: Double? {
        if case .double(let d) = self { return d }
        if case .int(let i) = self { return Double(i) }
        return nil
    }

    public var boolValue: Bool? {
        if case .bool(let b) = self { return b }
        return nil
    }

    public var arrayValue: [AnySendable]? {
        if case .array(let a) = self { return a }
        return nil
    }

    public var dictValue: [String: AnySendable]? {
        if case .object(let o) = self { return o }
        return nil
    }
}

/// Actor managing a live WebSocket connection to `wss://<host>/api/ws?token=<token>`.
public actor HivraGatewaySocket {
    private let session: URLSession
    private var webSocketTask: URLSessionWebSocketTask?
    private var receiveTask: Task<Void, Never>?
    private var heartbeatTask: Task<Void, Never>?
    private var nextRequestID = 1
    private var connectionGeneration: UInt64 = 0
    private var pendingRequests: [String: CheckedContinuation<[String: AnySendable], Error>] = [:]
    private var pendingTimeouts: [String: Task<Void, Never>] = [:]
    private var serverRequestRawIDs: [String: AnySendable] = [:]
    private var seenDeltaKeys: Set<GatewayFrameCodec.DeduplicationKey> = []
    private var continuation: AsyncStream<GatewayEvent>.Continuation?
    private var activeSessionID: String?
    private var isClosed = false
    private var sawModernReasoningDelta = false
    private var rawFrameObserver: (@Sendable (String) -> Void)?

    public init(session: URLSession = .shared) {
        self.session = session
    }

    deinit {
        heartbeatTask?.cancel()
        receiveTask?.cancel()
        webSocketTask?.cancel(with: .goingAway, reason: nil)
    }

    public func setRawFrameObserver(_ observer: (@Sendable (String) -> Void)?) {
        self.rawFrameObserver = observer
    }

    public func currentSessionID() -> String? {
        activeSessionID
    }

    public func connect(credentials: ChatCredentials) -> AsyncStream<GatewayEvent> {
        guard let url = credentials.webSocketURL else {
            return AsyncStream { continuation in
                continuation.yield(.error("Invalid specialist connection URL."))
                continuation.finish()
            }
        }
        return connect(url: url)
    }

    public func connect(url: URL) -> AsyncStream<GatewayEvent> {
        disconnect()
        connectionGeneration &+= 1
        let generation = connectionGeneration
        isClosed = false
        seenDeltaKeys.removeAll()

        return AsyncStream { continuation in
            self.continuation = continuation
            continuation.onTermination = { [weak self] _ in
                Task {
                    await self?.disconnect(ifGeneration: generation)
                }
            }

            let task = session.webSocketTask(with: url)
            self.webSocketTask = task
            task.resume()
            continuation.yield(.connected)

            self.receiveTask = Task { [weak self] in
                await self?.receiveLoop(task: task)
            }
            self.heartbeatTask = Task { [weak self] in
                await self?.heartbeatLoop(generation: generation)
            }
        }
    }

    private func disconnect(ifGeneration generation: UInt64) {
        guard connectionGeneration == generation else { return }
        disconnect()
    }

    public func disconnect() {
        connectionGeneration &+= 1
        isClosed = true
        activeSessionID = nil
        sawModernReasoningDelta = false
        seenDeltaKeys.removeAll(keepingCapacity: true)
        serverRequestRawIDs.removeAll()
        heartbeatTask?.cancel()
        heartbeatTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        webSocketTask?.cancel(with: .normalClosure, reason: nil)
        webSocketTask = nil
        for (_, timer) in pendingTimeouts {
            timer.cancel()
        }
        pendingTimeouts.removeAll()
        for (_, pending) in pendingRequests {
            pending.resume(throwing: HivraAPIError.network("Connection closed."))
        }
        pendingRequests.removeAll()
        continuation?.finish()
        continuation = nil
    }

    public func registerCapabilities(appVersion: String = "1.0") async {
        let params: [String: Any] = [
            "server_requests": true,
            "client": [
                "name": "hivra-ios",
                "version": appVersion,
                "kind": "mobile",
            ],
        ]
        _ = try? await sendRPC(method: "client.capabilities", params: params)
    }

    public func openOrResumeMostRecentSession() async throws {
        if let result = try? await sendRPC(method: "session.most_recent", params: [:]),
           let sid = result["session_id"]?.stringValue, !sid.isEmpty {
            let snapshot = GatewayFrameCodec.parseSessionSnapshot(result)
            activeSessionID = snapshot.sessionID
            seenDeltaKeys.removeAll()
            sawModernReasoningDelta = false
            continuation?.yield(.sessionReady(sessionID: snapshot.sessionID, messages: snapshot.messages, isBusy: snapshot.isBusy))
            return
        }
        try await createSession()
    }

    public func createSession() async throws {
        let result = try await sendRPC(method: "session.create", params: ["source": "ios"])
        let snapshot = GatewayFrameCodec.parseSessionSnapshot(result)
        activeSessionID = snapshot.sessionID
        seenDeltaKeys.removeAll()
        continuation?.yield(.sessionReady(sessionID: snapshot.sessionID, messages: snapshot.messages, isBusy: snapshot.isBusy))
    }

    public func resumeSession(sessionID: String) async throws {
        let result = try await sendRPC(method: "session.resume", params: ["session_id": sessionID])
        let snapshot = GatewayFrameCodec.parseSessionSnapshot(result)
        activeSessionID = snapshot.sessionID.isEmpty ? sessionID : snapshot.sessionID
        seenDeltaKeys.removeAll()
        continuation?.yield(.sessionReady(sessionID: activeSessionID ?? sessionID, messages: snapshot.messages, isBusy: snapshot.isBusy))
    }

    public func listSessions() async throws -> [ChatSessionSummary] {
        let result = try await sendRPC(method: "session.list", params: ["limit": 30])
        let sessions = GatewayFrameCodec.parseSessionList(result)
        continuation?.yield(.sessionsListed(sessions))
        return sessions
    }

    public func deleteSession(sessionID: String) async throws {
        _ = try await sendRPC(method: "session.delete", params: ["session_id": sessionID])
        if activeSessionID == sessionID {
            activeSessionID = nil
        }
    }

    public func sendPrompt(_ text: String) async throws {
        guard let sessionID = activeSessionID, !sessionID.isEmpty else {
            try await createSession()
            guard let newID = activeSessionID else {
                throw HivraAPIError.network("Could not start a conversation.")
            }
            _ = try await sendRPC(method: "prompt.submit", params: ["session_id": newID, "text": text])
            return
        }
        _ = try await sendRPC(method: "prompt.submit", params: ["session_id": sessionID, "text": text])
    }

    public func interruptActiveSession() async {
        guard let sessionID = activeSessionID else { return }
        _ = try? await sendRPC(method: "session.interrupt", params: ["session_id": sessionID])
    }

    public func respondToApproval(prompt: ApprovalPrompt, choice: ApprovalChoice, reason: String? = nil) async throws {
        var result: [String: Any] = ["choice": choice.rawValue]
        if let reason, !reason.isEmpty {
            result["reason"] = reason
        }
        let rawID = serverRequestRawIDs.removeValue(forKey: prompt.rpcRequestID)
        let text = try GatewayFrameCodec.encodeServerRequestResult(id: prompt.rpcRequestID, rawID: rawID, result: result)
        try await sendRaw(text)
    }

    public func respondToClarify(prompt: ClarifyPrompt, answers: [String: String], cancelled: Bool = false) async throws {
        let result: [String: Any] = [
            "answers": answers,
            "outcome": cancelled ? "cancelled" : "submitted",
        ]
        let rawID = serverRequestRawIDs.removeValue(forKey: prompt.rpcRequestID)
        let text = try GatewayFrameCodec.encodeServerRequestResult(id: prompt.rpcRequestID, rawID: rawID, result: result)
        try await sendRaw(text)
    }

    // MARK: - Internals

    private func sendRPC(
        method: String,
        params: [String: Any],
        timeoutSeconds: UInt64 = 20
    ) async throws -> [String: AnySendable] {
        let id = nextRequestID
        nextRequestID += 1
        let idKey = String(id)
        let payload = try GatewayFrameCodec.encodeRequest(id: id, method: method, params: params)

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { cont in
                if Task.isCancelled {
                    cont.resume(throwing: CancellationError())
                    return
                }
                pendingRequests[idKey] = cont
                Task { [weak self] in
                    guard let self else { return }
                    do {
                        try await self.sendRaw(payload)
                    } catch {
                        await self.failPending(idKey: idKey, error: error)
                    }
                }
                if timeoutSeconds > 0 {
                    pendingTimeouts[idKey] = Task { [weak self] in
                        try? await Task.sleep(for: .seconds(timeoutSeconds))
                        guard !Task.isCancelled else { return }
                        await self?.failPending(
                            idKey: idKey,
                            error: HivraAPIError.network("Specialist request timed out (\(method)).")
                        )
                    }
                }
            }
        } onCancel: {
            Task { [weak self] in
                await self?.failPending(idKey: idKey, error: CancellationError())
            }
        }
    }

    private func failPending(idKey: String, error: Error) {
        pendingTimeouts.removeValue(forKey: idKey)?.cancel()
        if let pending = pendingRequests.removeValue(forKey: idKey) {
            pending.resume(throwing: error)
        }
    }

    private func sendRaw(_ text: String) async throws {
        guard let task = webSocketTask else {
            throw HivraAPIError.network("Not connected to specialist.")
        }
        try await task.send(.string(text))
    }

    private func heartbeatLoop(generation: UInt64) async {
        while !Task.isCancelled && !isClosed && connectionGeneration == generation {
            try? await Task.sleep(for: .seconds(25))
            guard !Task.isCancelled && !isClosed && connectionGeneration == generation else { break }
            do {
                _ = try await sendRPC(method: "ping", params: [:], timeoutSeconds: 10)
            } catch {
                if !isClosed && connectionGeneration == generation {
                    handleConnectionFailure(message: error.localizedDescription)
                }
                break
            }
        }
    }

    private func handleConnectionFailure(message: String) {
        guard !isClosed else { return }
        isClosed = true
        activeSessionID = nil
        sawModernReasoningDelta = false
        seenDeltaKeys.removeAll(keepingCapacity: true)
        serverRequestRawIDs.removeAll()
        heartbeatTask?.cancel()
        heartbeatTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        webSocketTask = nil
        for (_, timer) in pendingTimeouts {
            timer.cancel()
        }
        pendingTimeouts.removeAll()
        let disconnectErr = HivraAPIError.network(message)
        for (_, pending) in pendingRequests {
            pending.resume(throwing: disconnectErr)
        }
        pendingRequests.removeAll()
        continuation?.yield(.disconnected(message))
        continuation?.finish()
        continuation = nil
    }

    private func receiveLoop(task: URLSessionWebSocketTask) async {
        while !Task.isCancelled && !isClosed {
            do {
                let message = try await task.receive()
                let text: String
                switch message {
                case .string(let s):
                    text = s
                case .data(let d):
                    text = String(decoding: d, as: UTF8.self)
                @unknown default:
                    continue
                }
                guard self.webSocketTask === task else { break }
                await handleIncoming(text: text)
            } catch {
                if !isClosed && self.webSocketTask === task {
                    handleConnectionFailure(message: error.localizedDescription)
                }
                break
            }
        }
    }

    private func handleIncoming(text: String) async {
        rawFrameObserver?(text)
        let frame = GatewayFrameCodec.parse(text: text)
        switch frame {
        case .ignored:
            return

        case .response(let id, let result, let errorMessage):
            pendingTimeouts.removeValue(forKey: id)?.cancel()
            if let pending = pendingRequests.removeValue(forKey: id) {
                if let errorMessage {
                    pending.resume(throwing: HivraAPIError.serverError(statusCode: 500, message: errorMessage))
                } else {
                    pending.resume(returning: result ?? [:])
                }
            }

        case .serverRequest(let id, let method, let params):
            let rawID = GatewayFrameCodec.extractRawID(text: text)
            switch method {
            case "approval":
                if let rawID {
                    if serverRequestRawIDs.count >= 256 { serverRequestRawIDs.removeAll() }
                    serverRequestRawIDs[id] = rawID
                }
                let prompt = GatewayFrameCodec.parseApprovalPrompt(rpcRequestID: id, params: params)
                continuation?.yield(.approvalRequest(prompt))
            case "clarify":
                if let rawID {
                    if serverRequestRawIDs.count >= 256 { serverRequestRawIDs.removeAll() }
                    serverRequestRawIDs[id] = rawID
                }
                let prompt = GatewayFrameCodec.parseClarifyPrompt(rpcRequestID: id, params: params)
                continuation?.yield(.clarifyRequest(prompt))
            default:
                // Never leave the backend blocked waiting for an unsupported desktop-only prompt.
                if let reply = try? GatewayFrameCodec.encodeServerRequestError(
                    id: id,
                    rawID: rawID,
                    code: -32601,
                    message: "Unsupported server request on mobile: \(method)"
                ) {
                    try? await sendRaw(reply)
                }
            }

        case .event(let name, let sessionID, let payload):
            let sessionScopedEvents: Set<String> = [
                "message.start", "message.delta", "reasoning.delta", "reasoning.available",
                "thinking.delta", "message.complete", "tool.start", "tool.complete",
                "status.update", "session.title",
            ]
            if sessionScopedEvents.contains(name),
               let sessionID, !sessionID.isEmpty,
               let active = activeSessionID, !active.isEmpty,
               sessionID != active {
                return
            }
            switch name {
            case "gateway.ready":
                continuation?.yield(.gatewayReady)

            case "message.start":
                sawModernReasoningDelta = false
                continuation?.yield(.messageStart(sessionID: sessionID))

            case "message.delta":
                guard let delta = payload["text"]?.stringValue, !delta.isEmpty else { return }
                if let turnID = payload["turn_id"]?.stringValue,
                   let segment = payload["segment"]?.intValue,
                   let offset = payload["offset"]?.intValue {
                    let key = GatewayFrameCodec.DeduplicationKey(turnID: turnID, segment: segment, offset: offset)
                    if seenDeltaKeys.contains(key) { return }
                    if seenDeltaKeys.count >= 4096 { seenDeltaKeys.removeAll(keepingCapacity: true) }
                    seenDeltaKeys.insert(key)
                }
                continuation?.yield(.messageDelta(text: delta))

            case "reasoning.delta", "reasoning.available":
                sawModernReasoningDelta = true
                if let delta = payload["text"]?.stringValue, !delta.isEmpty {
                    continuation?.yield(.reasoningDelta(text: delta))
                }

            case "thinking.delta":
                // Legacy fallback: Canary boxes emit both thinking.delta and reasoning.delta.
                guard !sawModernReasoningDelta else { return }
                if let delta = payload["text"]?.stringValue, !delta.isEmpty {
                    continuation?.yield(.reasoningDelta(text: delta))
                }

            case "message.complete":
                sawModernReasoningDelta = false
                seenDeltaKeys.removeAll(keepingCapacity: true)
                let text = payload["text"]?.stringValue
                let reasoning = payload["reasoning"]?.stringValue
                let warning = payload["warning"]?.stringValue
                let reused = payload["response_reused"]?.boolValue ?? false
                continuation?.yield(.messageComplete(text: text, reasoning: reasoning, warning: warning, responseReused: reused))

            case "tool.start":
                let toolID = payload["tool_id"]?.stringValue ?? UUID().uuidString
                let toolName = payload["name"]?.stringValue ?? "tool"
                let context = payload["preview"]?.stringValue ?? payload["context"]?.stringValue
                continuation?.yield(.toolStart(ChatToolCall(id: toolID, name: toolName, context: context, isRunning: true)))

            case "tool.complete":
                let toolID = payload["tool_id"]?.stringValue ?? ""
                let toolName = payload["name"]?.stringValue ?? "tool"
                let summary = payload["summary"]?.stringValue ?? payload["result_text"]?.stringValue
                let duration = payload["duration_s"]?.doubleValue
                continuation?.yield(.toolComplete(toolID: toolID, name: toolName, summary: summary, durationSeconds: duration))

            case "status.update":
                if let line = payload["text"]?.stringValue ?? payload["message"]?.stringValue {
                    continuation?.yield(.statusUpdate(line))
                }

            case "session.title":
                if let title = payload["title"]?.stringValue, !title.isEmpty {
                    continuation?.yield(.sessionTitleUpdated(title))
                }

            case "approval.cancelled":
                let reqID = payload["request_id"]?.stringValue
                if let reqID { serverRequestRawIDs.removeValue(forKey: reqID) }
                continuation?.yield(.approvalCancelled(requestID: reqID))

            case "error":
                let message = payload["message"]?.stringValue ?? "Something went wrong."
                continuation?.yield(.error(message))

            default:
                break
            }
        }
    }
}
