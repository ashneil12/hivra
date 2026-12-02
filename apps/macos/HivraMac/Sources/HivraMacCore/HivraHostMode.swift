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
