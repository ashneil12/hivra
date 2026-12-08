import Foundation

/// Power-user Hivra computer / agent row returned by `GET /api/hivra/agents` and `GET /api/hivra/agents/[id]`.
public struct HivraComputerAgent: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let name: String
    public let type: String
    public let status: String
    public let cpu: Double?
    public let ram: Int?
    public let deploymentMode: String?
    public let createdAt: String?
    public let computerSubstrate: String?
    public let computerProfile: String?
    public let desiredState: String?
    public let vmid: Int?
    public let ip: String?
    public let provisionedAt: String?
    public let chatURL: String?
    public let manageCapabilities: HivraManageCapabilities?

    public init(
        id: String,
        name: String,
        type: String,
        status: String,
        cpu: Double? = nil,
        ram: Int? = nil,
        deploymentMode: String? = nil,
        createdAt: String? = nil,
        computerSubstrate: String? = nil,
        computerProfile: String? = nil,
        desiredState: String? = nil,
        vmid: Int? = nil,
        ip: String? = nil,
        provisionedAt: String? = nil,
        chatURL: String? = nil,
        manageCapabilities: HivraManageCapabilities? = nil
    ) {
        self.id = id
        self.name = name
        self.type = type
        self.status = status
        self.cpu = cpu
        self.ram = ram
        self.deploymentMode = deploymentMode
        self.createdAt = createdAt
        self.computerSubstrate = computerSubstrate
        self.computerProfile = computerProfile
        self.desiredState = desiredState
        self.vmid = vmid
        self.ip = ip
        self.provisionedAt = provisionedAt
        self.chatURL = chatURL
        self.manageCapabilities = manageCapabilities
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
        computerSubstrate = container.decodeString(forKeys: ["computer_substrate", "computerSubstrate"])
        computerProfile = container.decodeString(forKeys: ["computer_profile", "computerProfile"])
        desiredState = container.decodeString(forKeys: ["desired_state", "desiredState"])
        vmid = container.decodeInt(forKeys: ["vmid"])
        ip = container.decodeString(forKeys: ["ip"])
        provisionedAt = container.decodeString(forKeys: ["provisioned_at", "provisionedAt"])
        chatURL = container.decodeString(forKeys: ["chat_url", "chatUrl"])
        manageCapabilities =
            (try? container.decodeIfPresent(
                HivraManageCapabilities.self,
                forKey: DynamicCodingKey("manage")
            )) ??
            (try? container.decodeIfPresent(
                HivraManageCapabilities.self,
                forKey: DynamicCodingKey("manageCapabilities")
            ))
    }

    public var runtimeDisplayName: String {
        if computerSubstrate == "gvisor" { return "Linux Sandbox" }
        if let profile = computerProfile?.lowercased() {
            switch profile {
            case "ubuntu-desktop": return "Ubuntu Desktop"
            case "omarchy": return "Omarchy"
            case "windows": return "Windows"
            case "linux-terminal": return "Linux Sandbox"
            default: break
            }
        }
        switch type.lowercased() {
        case "claude-code": return "Claude Code"
        case "codex": return "Codex"
        case "linux-desktop", "ubuntu-desktop": return "Ubuntu Desktop"
        case "linux-terminal": return "Linux Sandbox"
        case "windows": return "Windows"
        case "omarchy": return "Omarchy"
        case "aeon": return "Aeon"
        case "openclaw": return "OpenClaw"
        case "agent-zero": return "Agent Zero"
        default: return type.capitalized
        }
    }

    public var isComputer: Bool {
        if manageCapabilities?.kind == "computer" { return true }
        let lower = type.lowercased()
        return lower.contains("desktop") || lower == "windows" || lower == "omarchy" || lower == "linux-terminal"
    }

    public var isLinuxSandbox: Bool {
        computerSubstrate == "gvisor" || manageCapabilities?.variant == "linux-sandbox" || type.lowercased() == "linux-terminal"
    }

    public var placementLabel: String {
        if let label = manageCapabilities?.placement?.label, !label.isEmpty {
            return label
        }
        if computerSubstrate == "do-managed-session" { return "DigitalOcean" }
        if computerSubstrate == "provider-vm" { return "My cloud" }
        return deploymentMode == "self-managed" ? "My server" : "Hivra Cloud"
    }
}

public struct HivraAgentsListResponse: Codable, Sendable {
    public let agents: [HivraComputerAgent]
}

public struct HivraAgentDetailResponse: Codable, Sendable {
    public let agent: HivraComputerAgent
}
