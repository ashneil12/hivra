import Foundation

/// Consumer specialist persona returned by `GET /api/mobile/personas`.
public struct MobilePersona: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let displayName: String
    public let role: String
    public let pitch: String
    public let emoji: String
    public let goal: String
    public let isCustom: Bool
    public let suggestedFirstTasks: [String]

    public init(
        id: String,
        displayName: String,
        role: String,
        pitch: String,
        emoji: String,
        goal: String,
        isCustom: Bool,
        suggestedFirstTasks: [String]
    ) {
        self.id = id
        self.displayName = displayName
        self.role = role
        self.pitch = pitch
        self.emoji = emoji
        self.goal = goal
        self.isCustom = isCustom
        self.suggestedFirstTasks = suggestedFirstTasks
    }
}

public struct MobilePersonaCatalogResponse: Codable, Sendable {
    public let personas: [MobilePersona]
}
