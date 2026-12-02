import Foundation

public struct CustomPersonaInput: Codable, Sendable, Hashable {
    public let name: String
    public let emoji: String?
    public let expertise: String?

    public init(name: String, emoji: String? = nil, expertise: String? = nil) {
        self.name = name
        self.emoji = emoji
        self.expertise = expertise
    }
}

/// Request body for `POST /api/mobile/launch`.
public struct MobileLaunchRequest: Codable, Sendable, Hashable {
    public let personaId: String?
    public let custom: CustomPersonaInput?
    public let agentName: String
    public let goal: String?
    public let whoYouAre: String?
    public let workingOn: String?
    public let firstTask: String?

    public init(
        personaId: String? = nil,
        custom: CustomPersonaInput? = nil,
        agentName: String,
        goal: String? = nil,
        whoYouAre: String? = nil,
        workingOn: String? = nil,
        firstTask: String? = nil
    ) {
        self.personaId = personaId
        self.custom = custom
        self.agentName = agentName
        self.goal = goal
        self.whoYouAre = whoYouAre
        self.workingOn = workingOn
        self.firstTask = firstTask
    }
}

public struct MobileLaunchInstanceRef: Codable, Sendable, Hashable {
    public let id: String
    public let name: String?
    public let status: String?
}

public struct MobileLaunchAgentMeta: Codable, Sendable, Hashable {
    public let name: String
    public let emoji: String?
    public let personaId: String
    public let goal: String?
}

public struct MobileLaunchPollingHint: Codable, Sendable, Hashable {
    public let statusUrl: String
    public let retryAfterMs: Int
}

public struct MobileLaunchResponse: Codable, Sendable, Hashable {
    public let instance: MobileLaunchInstanceRef
    public let agent: MobileLaunchAgentMeta
    public let polling: MobileLaunchPollingHint
}
