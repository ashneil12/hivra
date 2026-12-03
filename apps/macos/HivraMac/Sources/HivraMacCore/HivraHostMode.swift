import Foundation

public struct HivraHostCapabilities: Codable, Equatable, Sendable {
    public let cpuCores: Int?
    public let memoryGb: Double?
    public let dockerAvailable: Bool?
    public let wslAvailable: Bool?
    public let lidClosedAwake: Bool?

    public init(
        cpuCores: Int? = nil,
        memoryGb: Double? = nil,
        dockerAvailable: Bool? = nil,
        wslAvailable: Bool? = nil,
        lidClosedAwake: Bool? = nil
    ) {
        self.cpuCores = cpuCores
        self.memoryGb = memoryGb
        self.dockerAvailable = dockerAvailable
        self.wslAvailable = wslAvailable
        self.lidClosedAwake = lidClosedAwake
    }
}

public struct HivraDiscoveredLanHost: Codable, Equatable, Identifiable, Sendable {
    public var id: String { nodeId }
    public let nodeId: String
    public let name: String
    public let hostname: String
    public let platform: String
    public let arch: String
    public let address: String
    public let daemonPort: Int
    public let sshPort: Int
    public let pairingHint: String
    public let capabilities: HivraHostCapabilities

    public init(
        nodeId: String,
        name: String,
        hostname: String,
        platform: String,
        arch: String,
        address: String,
        daemonPort: Int = 41235,
        sshPort: Int = 22,
        pairingHint: String = "****-****",
        capabilities: HivraHostCapabilities = HivraHostCapabilities()
    ) {
        self.nodeId = nodeId
        self.name = name
        self.hostname = hostname
        self.platform = platform
        self.arch = arch
        self.address = address
        self.daemonPort = daemonPort
        self.sshPort = sshPort
        self.pairingHint = pairingHint
        self.capabilities = capabilities
    }
}

public enum HivraLanDiscoveryCodec {
    public static let protocolVersion = "hivra-lan-v1"
    public static let defaultDiscoveryPort: UInt16 = 41234
    public static let defaultDaemonPort: UInt16 = 41235
    public static let multicastAddress = "224.0.0.251"

    private struct ProbePayload: Codable {
        let `protocol`: String
        let type: String
        let nonce: String
    }

    private struct BeaconPayload: Codable {
        let `protocol`: String
        let type: String
        let nonce: String?
        let nodeId: String
        let name: String
        let hostname: String
        let platform: String
        let arch: String?
        let daemonPort: Int?
        let sshPort: Int?
        let pairingHint: String?
        let capabilities: HivraHostCapabilities?
    }

    public static func encodeDiscoverProbe(nonce: String) -> Data? {
        try? JSONEncoder().encode(
            ProbePayload(protocol: protocolVersion, type: "discover", nonce: nonce)
        )
    }

    public static func decodeHostBeacon(
        _ data: Data,
        expectedNonce: String,
        senderAddress: String
    ) -> HivraDiscoveredLanHost? {
        guard let beacon = try? JSONDecoder().decode(BeaconPayload.self, from: data) else {
            return nil
        }
        guard beacon.`protocol` == protocolVersion, beacon.type == "host-beacon" else {
            return nil
        }
        if let nonce = beacon.nonce, !nonce.isEmpty, nonce != expectedNonce {
            return nil
        }
        return HivraDiscoveredLanHost(
            nodeId: beacon.nodeId,
            name: beacon.name,
            hostname: beacon.hostname,
            platform: beacon.platform,
            arch: beacon.arch ?? "x64",
            address: senderAddress,
            daemonPort: beacon.daemonPort ?? Int(defaultDaemonPort),
            sshPort: beacon.sshPort ?? 22,
            pairingHint: beacon.pairingHint ?? "****-****",
            capabilities: beacon.capabilities ?? HivraHostCapabilities()
        )
    }

    public static func maskPairingCode(_ code: String) -> String {
        let clean = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard clean.count >= 4 else { return "****-****" }
        let prefix = clean.prefix(2)
        let suffix = clean.suffix(2)
        return "\(prefix)**-**\(suffix)"
    }
}

public enum HivraMacPowerPolicy {
    public static let keepAwakeExecutable = "/usr/bin/caffeinate"
    public static let keepAwakeArguments = ["-s", "-i"]
}


public struct HivraHostSettings: Codable, Equatable, Sendable {
    public var lidClosedAwake: Bool
    public var allowRemoteCommands: Bool
    public var allowScreenStream: Bool
    public var allowAgents: Bool
    public var lanDiscoverable: Bool
    public var agentIsolationMode: String
    public var agentSubnetCidr: String
    public var agentEgressPolicy: String
    public var workspaceRoot: String
    public var machineRole: String
    public var roleTags: [String]
    public var nasMountPoint: String

    public init(
        lidClosedAwake: Bool = true,
        allowRemoteCommands: Bool = true,
        allowScreenStream: Bool = true,
        allowAgents: Bool = true,
        lanDiscoverable: Bool = true,
        agentIsolationMode: String = "host",
        agentSubnetCidr: String = "10.240.42.0/24",
        agentEgressPolicy: String = "internet-no-lan",
        workspaceRoot: String = "",
        machineRole: String = "general",
        roleTags: [String] = [],
        nasMountPoint: String = ""
    ) {
        self.lidClosedAwake = lidClosedAwake
        self.allowRemoteCommands = allowRemoteCommands
        self.allowScreenStream = allowScreenStream
        self.allowAgents = allowAgents
        self.lanDiscoverable = lanDiscoverable
        self.agentIsolationMode = agentIsolationMode
        self.agentSubnetCidr = agentSubnetCidr
        self.agentEgressPolicy = agentEgressPolicy
        self.workspaceRoot = workspaceRoot
        self.machineRole = machineRole
        self.roleTags = roleTags
        self.nasMountPoint = nasMountPoint
    }

    private enum CodingKeys: String, CodingKey {
        case lidClosedAwake, allowRemoteCommands, allowScreenStream, allowAgents, lanDiscoverable
        case agentIsolationMode, agentSubnetCidr, agentEgressPolicy, workspaceRoot
        case machineRole, roleTags, nasMountPoint
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.lidClosedAwake = try c.decodeIfPresent(Bool.self, forKey: .lidClosedAwake) ?? true
        self.allowRemoteCommands = try c.decodeIfPresent(Bool.self, forKey: .allowRemoteCommands) ?? true
        self.allowScreenStream = try c.decodeIfPresent(Bool.self, forKey: .allowScreenStream) ?? true
        self.allowAgents = try c.decodeIfPresent(Bool.self, forKey: .allowAgents) ?? true
        self.lanDiscoverable = try c.decodeIfPresent(Bool.self, forKey: .lanDiscoverable) ?? true
        self.agentIsolationMode = try c.decodeIfPresent(String.self, forKey: .agentIsolationMode) ?? "host"
        self.agentSubnetCidr = try c.decodeIfPresent(String.self, forKey: .agentSubnetCidr) ?? "10.240.42.0/24"
        self.agentEgressPolicy = try c.decodeIfPresent(String.self, forKey: .agentEgressPolicy) ?? "internet-no-lan"
        self.workspaceRoot = try c.decodeIfPresent(String.self, forKey: .workspaceRoot) ?? ""
        self.machineRole = try c.decodeIfPresent(String.self, forKey: .machineRole) ?? "general"
        self.roleTags = try c.decodeIfPresent([String].self, forKey: .roleTags) ?? []
        self.nasMountPoint = try c.decodeIfPresent(String.self, forKey: .nasMountPoint) ?? ""
    }
}

public struct HivraHostEnableRequest: Equatable, Sendable {
    public let hubURL: URL
    public let claimToken: String
    public let settings: HivraHostSettings
    public let name: String?

    public init(
        hubURL: URL,
        claimToken: String,
        settings: HivraHostSettings = HivraHostSettings(),
        name: String? = nil
    ) {
        self.hubURL = hubURL
        self.claimToken = claimToken
        self.settings = settings
        self.name = name
    }
}

public enum HivraHostDeepLinkParser {
    private static let trustedHttpsHosts: Set<String> = [
        "hivra.cloud",
        "www.hivra.cloud",
        "canary.hermesos.cloud",
        "canary.hivra.cloud",
    ]

    public static func isSafeHubURL(_ url: URL, allowedOrigins: [URL] = []) -> Bool {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else {
            return false
        }
        if scheme == "https", trustedHttpsHosts.contains(host) {
            return true
        }
        if scheme == "http", (host == "localhost" || host == "127.0.0.1") {
            return true
        }
        // Allow an explicit user-configured profile origin (e.g., self-hosted Hivra).
        for allowed in allowedOrigins {
            if allowed.scheme?.lowercased() == scheme,
               allowed.host?.lowercased() == host,
               allowed.port == url.port {
                return true
            }
        }
        return false
    }

    public static func parse(_ url: URL, allowedOrigins: [URL] = []) -> HivraHostEnableRequest? {
        guard url.scheme?.lowercased() == "hivra",
              url.host?.lowercased() == "host",
              url.path.lowercased() == "/enable",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems else {
            return nil
        }

        func value(_ key: String) -> String? {
            items.first(where: { $0.name == key })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        func boolFlag(_ key: String, default fallback: Bool) -> Bool {
            guard let raw = value(key)?.lowercased() else { return fallback }
            if raw == "0" || raw == "false" { return false }
            if raw == "1" || raw == "true" { return true }
            return fallback
        }

        guard let hubRaw = value("hub"),
              let hubURL = URL(string: hubRaw),
              isSafeHubURL(hubURL, allowedOrigins: allowedOrigins),
              let claim = value("claim"),
              claim.hasPrefix("hvc_"),
              claim.count >= 12 else {
            return nil
        }

        let settings = HivraHostSettings(
            lidClosedAwake: boolFlag("lid_closed", default: true),
            allowRemoteCommands: boolFlag("commands", default: true),
            allowScreenStream: boolFlag("screen", default: true),
            allowAgents: boolFlag("agents", default: true),
            lanDiscoverable: boolFlag("lan", default: true)
        )
        let name = value("name").flatMap { $0.isEmpty ? nil : $0 }
        return HivraHostEnableRequest(hubURL: hubURL, claimToken: claim, settings: settings, name: name)
    }

    public static func parseAgentsConnect(_ url: URL, allowedOrigins: [URL] = []) -> HivraAgentsConnectRequest? {
        guard url.scheme?.lowercased() == "hivra",
              url.host?.lowercased() == "agents",
              url.path.lowercased() == "/connect",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = components.queryItems else {
            return nil
        }
        func value(_ key: String) -> String? {
            items.first(where: { $0.name == key })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard let hubRaw = value("hub"),
              let hubURL = URL(string: hubRaw),
              isSafeHubURL(hubURL, allowedOrigins: allowedOrigins),
              let code = value("code"),
              code.hasPrefix("hvx_"),
              code.count >= 20,
              code.count <= 160 else {
            return nil
        }
        return HivraAgentsConnectRequest(hubURL: hubURL, exchangeCode: code)
    }
}

public struct HivraAgentsConnectRequest: Equatable, Sendable {
    public let hubURL: URL
    public let exchangeCode: String

    public init(hubURL: URL, exchangeCode: String) {
        self.hubURL = hubURL
        self.exchangeCode = exchangeCode
    }
}
