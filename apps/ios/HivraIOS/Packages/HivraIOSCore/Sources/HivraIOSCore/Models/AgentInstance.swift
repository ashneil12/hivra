import Foundation

/// Pending approval or clarification surfaced on `GET /api/instances?summary=true`.
public struct PendingPromptSummary: Codable, Sendable, Hashable {
    public let promptId: String?
    public let kind: String?
    public let summary: String?
    public let command: String?
    public let sessionKey: String?
    public let createdAt: String?
    public let expiresAt: String?

    enum CodingKeys: String, CodingKey {
        case promptId = "prompt_id"
        case kind
        case summary
        case command
        case sessionKey = "session_key"
        case createdAt = "created_at"
        case expiresAt = "expires_at"
    }

    public init(
        promptId: String? = nil,
        kind: String? = nil,
        summary: String? = nil,
        command: String? = nil,
        sessionKey: String? = nil,
        createdAt: String? = nil,
        expiresAt: String? = nil
    ) {
        self.promptId = promptId
        self.kind = kind
        self.summary = summary
        self.command = command
        self.sessionKey = sessionKey
        self.createdAt = createdAt
        self.expiresAt = expiresAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        promptId = container.decodeString(forKeys: ["promptId", "prompt_id"])
        kind = container.decodeString(forKeys: ["kind"])
        summary = container.decodeString(forKeys: ["summary"])
        command = container.decodeString(forKeys: ["command"])
        sessionKey = container.decodeString(forKeys: ["sessionKey", "session_key"])
        createdAt = container.decodeString(forKeys: ["createdAt", "created_at"])
        expiresAt = container.decodeString(forKeys: ["expiresAt", "expires_at"])
    }
}

public struct InstanceAlertSummary: Codable, Sendable, Hashable {
    public let message: String?
    public let severity: String?
    public let createdAt: String?

    public init(message: String? = nil, severity: String? = nil, createdAt: String? = nil) {
        self.message = message
        self.severity = severity
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        message = container.decodeString(forKeys: ["message", "summary", "error"])
        severity = container.decodeString(forKeys: ["severity", "level"])
        createdAt = container.decodeString(forKeys: ["createdAt", "created_at"])
    }
}

/// Summary row returned by `GET /api/instances?summary=true`.
public struct AgentInstanceSummary: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let status: String
    public let provider: String?
    public let createdAt: String?
    public let firstUsageAt: String?
    public let cpuLimit: Double?
    public let ramLimit: Int?
    public let lifecycleState: String?
    public let pausedReason: String?
    public let pendingPrompt: PendingPromptSummary?
    public let failureAlert: InstanceAlertSummary?

    enum CodingKeys: String, CodingKey {
        case id
        case name
        case status
        case provider
        case createdAt = "created_at"
        case firstUsageAt = "first_usage_at"
        case cpuLimit = "cpu_limit"
        case ramLimit = "ram_limit"
        case lifecycleState = "lifecycle_state"
        case pausedReason = "paused_reason"
        case pendingPrompt
        case failureAlert
    }

    public init(
        id: String,
        name: String,
        status: String,
        provider: String? = nil,
        createdAt: String? = nil,
        firstUsageAt: String? = nil,
        cpuLimit: Double? = nil,
        ramLimit: Int? = nil,
        lifecycleState: String? = nil,
        pausedReason: String? = nil,
        pendingPrompt: PendingPromptSummary? = nil,
        failureAlert: InstanceAlertSummary? = nil
    ) {
        self.id = id
        self.name = name
        self.status = status
        self.provider = provider
        self.createdAt = createdAt
        self.firstUsageAt = firstUsageAt
        self.cpuLimit = cpuLimit
        self.ramLimit = ramLimit
        self.lifecycleState = lifecycleState
        self.pausedReason = pausedReason
        self.pendingPrompt = pendingPrompt
        self.failureAlert = failureAlert
    }

    public var isRunning: Bool {
        status.lowercased() == "running"
    }

    public var isProvisioning: Bool {
        let lower = status.lowercased()
        return lower == "provisioning" || lower == "redeploying" || lower == "starting"
    }

    public var isWakeable: Bool {
        let lower = status.lowercased()
        return lower == "stopped" || lower == "paused"
    }

    public var needsAttention: Bool {
        pendingPrompt != nil
    }

    public var consumerStatusLabel: String {
        if pendingPrompt != nil { return "Needs your OK" }
        switch status.lowercased() {
        case "running": return "Online"
        case "provisioning", "redeploying", "starting": return "Starting up"
        case "paused", "stopped": return "Asleep"
        case "error", "failed": return "Needs attention"
        default: return status.capitalized
        }
    }
}

/// Shared flexible coding key for tolerant decoding across snake_case and camelCase fields.
struct DynamicCodingKey: CodingKey, Hashable {
    let stringValue: String
    let intValue: Int?

    init?(stringValue: String) {
        self.stringValue = stringValue
        self.intValue = nil
    }

    init?(intValue: Int) {
        self.stringValue = "\(intValue)"
        self.intValue = intValue
    }

    init(_ name: String) {
        self.stringValue = name
        self.intValue = nil
    }
}

extension KeyedDecodingContainer where Key == DynamicCodingKey {
    func decodeString(forKeys keys: [String]) -> String? {
        for key in keys {
            if let value = try? decodeIfPresent(String.self, forKey: DynamicCodingKey(key)) {
                return value
            }
        }
        return nil
    }

    func decodeInt(forKeys keys: [String]) -> Int? {
        for key in keys {
            if let value = try? decodeIfPresent(Int.self, forKey: DynamicCodingKey(key)) {
                return value
            }
        }
        return nil
    }

    func decodeDouble(forKeys keys: [String]) -> Double? {
        for key in keys {
            if let value = try? decodeIfPresent(Double.self, forKey: DynamicCodingKey(key)) {
                return value
            }
        }
        return nil
    }

    func decodeBool(forKeys keys: [String]) -> Bool? {
        for key in keys {
            if let value = try? decodeIfPresent(Bool.self, forKey: DynamicCodingKey(key)) {
                return value
            }
        }
        return nil
    }
}
