import Foundation

/// Power-user Hivra computer / agent row returned by `GET /api/hivra/agents`.
public struct HivraComputerAgent: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let type: String
    public let status: String
    public let cpu: Double?
    public let ram: Int?
    public let deploymentMode: String?
    public let createdAt: String?

    public init(
        id: String,
        name: String,
        type: String,
        status: String,
        cpu: Double? = nil,
        ram: Int? = nil,
        deploymentMode: String? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.name = name
        self.type = type
        self.status = status
        self.cpu = cpu
        self.ram = ram
        self.deploymentMode = deploymentMode
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        id = container.decodeString(forKeys: ["id"]) ?? UUID().uuidString
        name = container.decodeString(forKeys: ["name"]) ?? "Computer"
        type = container.decodeString(forKeys: ["type", "agentType"]) ?? "agent"
        status = container.decodeString(forKeys: ["status"]) ?? "unknown"
        cpu = container.decodeDouble(forKeys: ["cpu", "cpu_limit"])
        ram = container.decodeInt(forKeys: ["ram", "ram_limit"])
        deploymentMode = container.decodeString(forKeys: ["deployment_mode", "deploymentMode"])
        createdAt = container.decodeString(forKeys: ["created_at", "createdAt"])
    }

    public var runtimeDisplayName: String {
        switch type.lowercased() {
        case "claude-code": "Claude Code"
        case "codex": "Codex"
        case "linux-desktop", "ubuntu-desktop": "Ubuntu Desktop"
        case "linux-terminal": "Linux Terminal"
        case "windows": "Windows"
        case "omarchy": "Omarchy"
        case "aeon": "Aeon"
        case "openclaw": "OpenClaw"
        case "agent-zero": "Agent Zero"
        default: type.capitalized
        }
    }

    public var isComputer: Bool {
        let lower = type.lowercased()
        return lower.contains("desktop") || lower == "windows" || lower == "omarchy" || lower == "linux-terminal"
    }

    public var placementLabel: String {
        deploymentMode == "self-managed" ? "My server" : "Hivra Cloud"
    }

    public func dashboardURL(on environment: HivraEnvironment) -> URL {
        environment.baseURL.appendingPathComponent("dashboard/agent/\(id)")
    }
}

public struct HivraAgentsListResponse: Codable, Sendable {
    public let agents: [HivraComputerAgent]
}
