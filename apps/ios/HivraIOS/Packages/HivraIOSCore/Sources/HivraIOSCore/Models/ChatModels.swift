import Foundation

/// Ready payload from `GET /api/instances/[id]/mobile-chat-credentials` (HTTP 200, bare JSON).
public struct ChatCredentials: Codable, Sendable, Hashable {
    public let host: String
    public let token: String
    public let wsPath: String
    public let sessionsPath: String

    public init(host: String, token: String, wsPath: String = "/api/ws", sessionsPath: String = "/api/sessions") {
        self.host = host
        self.token = token
        self.wsPath = wsPath
        self.sessionsPath = sessionsPath
    }

    public var webSocketURL: URL? {
        let trimmedHost = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedPath = wsPath.hasPrefix("/") ? wsPath : "/\(wsPath)"
        guard !trimmedHost.isEmpty,
              !trimmedToken.isEmpty,
              !trimmedHost.contains("/"),
              !trimmedHost.contains("?"),
              !trimmedHost.contains("#"),
              !trimmedHost.contains("@"),
              !trimmedHost.contains("\\"),
              trimmedHost.rangeOfCharacter(from: .whitespacesAndNewlines) == nil,
              !normalizedPath.contains(".."),
              !normalizedPath.contains("?"),
              !normalizedPath.contains("#"),
              !normalizedPath.contains("\\"),
              var components = URLComponents(string: "wss://\(trimmedHost)"),
              components.user == nil,
              components.password == nil,
              let parsedHost = components.host,
              !parsedHost.isEmpty
        else {
            return nil
        }
        components.scheme = "wss"
        components.path = normalizedPath
        components.queryItems = [URLQueryItem(name: "token", value: trimmedToken)]
        return components.url
    }
}

/// Warming payload from `GET /api/instances/[id]/mobile-chat-credentials` (HTTP 202, bare JSON).
public struct PendingChatCredentials: Codable, Sendable, Hashable {
    public let kind: String
    public let reason: String?
    public let instanceStatus: String?
    public let retryAfterMs: Int
    public let message: String

    public init(
        kind: String = "pending",
        reason: String? = nil,
        instanceStatus: String? = nil,
        retryAfterMs: Int = 4000,
        message: String = "Your specialist is warming up."
    ) {
        self.kind = kind
        self.reason = reason
        self.instanceStatus = instanceStatus
        self.retryAfterMs = retryAfterMs
        self.message = message
    }
}

public enum ChatCredentialsResult: Sendable, Hashable {
    case ready(ChatCredentials)
    case pending(PendingChatCredentials)
    case notRunning(status: String?, message: String)
}

public struct ChatSessionSummary: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let title: String
    public let preview: String
    public let startedAt: Double
    public let messageCount: Int

    public init(id: String, title: String, preview: String, startedAt: Double, messageCount: Int) {
        self.id = id
        self.title = title
        self.preview = preview
        self.startedAt = startedAt
        self.messageCount = messageCount
    }
}

public enum ChatRole: String, Codable, Sendable {
    case user
    case assistant
    case system
}

public struct ChatToolCall: Identifiable, Sendable, Hashable {
    public let id: String
    public let name: String
    public var context: String?
    public var summary: String?
    public var isRunning: Bool
    public var durationSeconds: Double?

    public init(
        id: String,
        name: String,
        context: String? = nil,
        summary: String? = nil,
        isRunning: Bool = true,
        durationSeconds: Double? = nil
    ) {
        self.id = id
        self.name = name
        self.context = context
        self.summary = summary
        self.isRunning = isRunning
        self.durationSeconds = durationSeconds
    }

    public var consumerLabel: String {
        switch name.lowercased() {
        case let n where n.contains("search") || n.contains("web"): "Searching the web"
        case let n where n.contains("read") || n.contains("file"): "Reading files"
        case let n where n.contains("write") || n.contains("edit"): "Updating files"
        case let n where n.contains("terminal") || n.contains("bash") || n.contains("exec"): "Running a step"
        case let n where n.contains("browser"): "Browsing a page"
        default: name.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}

public struct ChatMessage: Identifiable, Sendable, Hashable {
    public let id: String
    public let role: ChatRole
    public var text: String
    public var reasoning: String?
    public var tools: [ChatToolCall]
    public var isStreaming: Bool
    public var warning: String?
    public var timestamp: Date

    public init(
        id: String = UUID().uuidString,
        role: ChatRole,
        text: String,
        reasoning: String? = nil,
        tools: [ChatToolCall] = [],
        isStreaming: Bool = false,
        warning: String? = nil,
        timestamp: Date = Date()
    ) {
        self.id = id
        self.role = role
        self.text = text
        self.reasoning = reasoning
        self.tools = tools
        self.isStreaming = isStreaming
        self.warning = warning
        self.timestamp = timestamp
    }
}

public enum ApprovalChoice: String, Codable, Sendable, CaseIterable {
    case once
    case session
    case always
    case deny

    public var label: String {
        switch self {
        case .once: "Allow once"
        case .session: "Allow this chat"
        case .always: "Always allow"
        case .deny: "Deny"
        }
    }
}

public struct ApprovalPrompt: Identifiable, Sendable, Hashable {
    public let id: String
    public let rpcRequestID: String
    public let sessionID: String
    public let requestID: String
    public let kind: String
    public let command: String
    public let description: String
    public let risk: String?
    public let path: String?
    public let host: String?
    public let choices: [ApprovalChoice]

    public init(
        rpcRequestID: String,
        sessionID: String,
        requestID: String,
        kind: String = "command",
        command: String = "",
        description: String = "",
        risk: String? = nil,
        path: String? = nil,
        host: String? = nil,
        choices: [ApprovalChoice] = [.once, .session, .deny]
    ) {
        self.id = "\(rpcRequestID):\(requestID)"
        self.rpcRequestID = rpcRequestID
        self.sessionID = sessionID
        self.requestID = requestID
        self.kind = kind
        self.command = command
        self.description = description
        self.risk = risk
        self.path = path
        self.host = host
        self.choices = choices.isEmpty ? [.once, .deny] : choices
    }
}

public struct ClarifyQuestionItem: Identifiable, Sendable, Hashable {
    public var id: String { qid }
    public let qid: String
    public let question: String
    public let choices: [String]
    public let multiSelect: Bool

    public init(qid: String, question: String, choices: [String] = [], multiSelect: Bool = false) {
        self.qid = qid
        self.question = question
        self.choices = choices
        self.multiSelect = multiSelect
    }
}

public struct ClarifyPrompt: Identifiable, Sendable, Hashable {
    public var id: String { rpcRequestID }
    public let rpcRequestID: String
    public let sessionID: String
    public let questions: [ClarifyQuestionItem]

    public init(rpcRequestID: String, sessionID: String, questions: [ClarifyQuestionItem]) {
        self.rpcRequestID = rpcRequestID
        self.sessionID = sessionID
        self.questions = questions
    }
}
