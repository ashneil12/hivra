import Foundation

// MARK: - Manage Capabilities (`GET /api/hivra/agents/[id]`)

public struct HivraManageCap: Codable, Sendable, Hashable {
    public let state: String
    public let code: String?
    public let reason: String?

    public init(state: String, code: String? = nil, reason: String? = nil) {
        self.state = state
        self.code = code
        self.reason = reason
    }

    public var isAvailable: Bool { state == "available" }
    public var isBlocked: Bool { state == "blocked" }
    public var isUnavailable: Bool { state == "unavailable" }
}

public struct HivraPowerLabels: Codable, Sendable, Hashable {
    public let start: String?
    public let stop: String?

    public init(start: String? = nil, stop: String? = nil) {
        self.start = start
        self.stop = stop
    }
}

public struct HivraPowerCapabilities: Codable, Sendable, Hashable {
    public let start: HivraManageCap
    public let stop: HivraManageCap
    public let restart: HivraManageCap?
    public let forceStop: HivraManageCap?
    public let forceRestart: HivraManageCap?
    public let labels: HivraPowerLabels?

    public init(
        start: HivraManageCap,
        stop: HivraManageCap,
        restart: HivraManageCap? = nil,
        forceStop: HivraManageCap? = nil,
        forceRestart: HivraManageCap? = nil,
        labels: HivraPowerLabels? = nil
    ) {
        self.start = start
        self.stop = stop
        self.restart = restart
        self.forceStop = forceStop
        self.forceRestart = forceRestart
        self.labels = labels
    }
}

public struct HivraResizeCapability: Codable, Sendable, Hashable {
    public let kind: String
    public let cap: HivraManageCap

    public init(kind: String, cap: HivraManageCap) {
        self.kind = kind
        self.cap = cap
    }
}

public struct HivraRestorePointsCapability: Codable, Sendable, Hashable {
    public let state: String
    public let code: String?
    public let reason: String?
    public let maximum: Int?

    public init(state: String, code: String? = nil, reason: String? = nil, maximum: Int? = nil) {
        self.state = state
        self.code = code
        self.reason = reason
        self.maximum = maximum
    }

    public var isAvailable: Bool { state == "available" }
    public var isUnavailable: Bool { state == "unavailable" }
}

public struct HivraDestroyCapability: Codable, Sendable, Hashable {
    public let cap: HivraManageCap
    public let extraWarning: String?

    public init(cap: HivraManageCap, extraWarning: String? = nil) {
        self.cap = cap
        self.extraWarning = extraWarning
    }
}

public struct HivraManageDetail: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let label: String
    public let value: String
    public let copy: Bool?
    public let format: String?

    public init(id: String, label: String, value: String, copy: Bool? = nil, format: String? = nil) {
        self.id = id
        self.label = label
        self.value = value
        self.copy = copy
        self.format = format
    }
}

public struct HivraUnavailableCap: Codable, Sendable, Hashable {
    public let capability: String
    public let reason: String

    public init(capability: String, reason: String) {
        self.capability = capability
        self.reason = reason
    }
}

public struct HivraManagePlacement: Codable, Sendable, Hashable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct HivraManageCapabilities: Codable, Sendable, Hashable {
    public let kind: String
    public let variant: String
    public let placement: HivraManagePlacement?
    public let rename: HivraManageCap?
    public let power: HivraPowerCapabilities?
    public let resize: HivraResizeCapability?
    public let usage: HivraManageCap?
    public let restorePoints: HivraRestorePointsCapability?
    public let connectionServiceUpdate: HivraManageCap?
    public let destroy: HivraDestroyCapability?
    public let details: [HivraManageDetail]
    public let notAvailable: [HivraUnavailableCap]

    public init(
        kind: String,
        variant: String,
        placement: HivraManagePlacement? = nil,
        rename: HivraManageCap? = nil,
        power: HivraPowerCapabilities? = nil,
        resize: HivraResizeCapability? = nil,
        usage: HivraManageCap? = nil,
        restorePoints: HivraRestorePointsCapability? = nil,
        connectionServiceUpdate: HivraManageCap? = nil,
        destroy: HivraDestroyCapability? = nil,
        details: [HivraManageDetail] = [],
        notAvailable: [HivraUnavailableCap] = []
    ) {
        self.kind = kind
        self.variant = variant
        self.placement = placement
        self.rename = rename
        self.power = power
        self.resize = resize
        self.usage = usage
        self.restorePoints = restorePoints
        self.connectionServiceUpdate = connectionServiceUpdate
        self.destroy = destroy
        self.details = details
        self.notAvailable = notAvailable
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "agent"
        variant = (try? c.decode(String.self, forKey: .variant)) ?? "chat-agent"
        placement = try? c.decodeIfPresent(HivraManagePlacement.self, forKey: .placement)
        rename = try? c.decodeIfPresent(HivraManageCap.self, forKey: .rename)
        power = try? c.decodeIfPresent(HivraPowerCapabilities.self, forKey: .power)
        resize = try? c.decodeIfPresent(HivraResizeCapability.self, forKey: .resize)
        usage = try? c.decodeIfPresent(HivraManageCap.self, forKey: .usage)
        restorePoints = try? c.decodeIfPresent(HivraRestorePointsCapability.self, forKey: .restorePoints)
        connectionServiceUpdate = try? c.decodeIfPresent(HivraManageCap.self, forKey: .connectionServiceUpdate)
        destroy = try? c.decodeIfPresent(HivraDestroyCapability.self, forKey: .destroy)
        details = (try? c.decodeIfPresent([HivraManageDetail].self, forKey: .details)) ?? []
        notAvailable = (try? c.decodeIfPresent([HivraUnavailableCap].self, forKey: .notAvailable)) ?? []
    }
}

// MARK: - Live Computer Usage (`GET /api/hivra/agents/[id]/usage`)

public struct HivraComputerUsage: Codable, Sendable, Hashable {
    public struct Power: Codable, Sendable, Hashable {
        public let observed: String
        public let recorded: String
        public let matches: Bool?
    }

    public struct CPU: Codable, Sendable, Hashable {
        public let percent: Double
        public let vcpus: Double
    }

    public struct Memory: Codable, Sendable, Hashable {
        public let usedBytes: Double
        public let maximumBytes: Double
        public let includesCache: Bool
    }

    public struct Disk: Codable, Sendable, Hashable {
        public let usedBytes: Double?
        public let sizeBytes: Double?
        public let allocatedBytes: Double?
        public let filesystem: String?
        public let guestReported: Bool
    }

    public let supported: Bool
    public let source: String
    public let reason: String?
    public let observedAt: String?
    public let ageSeconds: Double?
    public let stale: Bool
    public let refreshing: Bool
    public let power: Power
    public let uptimeSeconds: Double?
    public let cpu: CPU?
    public let memory: Memory?
    public let disk: Disk?
    public let notes: [String]

    public var formattedUptime: String? {
        guard let seconds = uptimeSeconds else { return nil }
        return Self.formatUptime(seconds)
    }

    public var formattedMemory: String? {
        guard let memory else { return nil }
        return "\(Self.formatGb(memory.usedBytes)) / \(Self.formatGb(memory.maximumBytes)) GB"
    }

    public var formattedDisk: String? {
        guard let disk else { return nil }
        if let used = disk.usedBytes, let size = disk.sizeBytes {
            return "\(Self.formatGb(used)) / \(Self.formatGb(size)) GB"
        }
        if let alloc = disk.allocatedBytes {
            return "\(Self.formatGb(alloc)) GB allocated"
        }
        return nil
    }

    private static func safeNonNegativeInt(_ value: Double) -> Int {
        guard value.isFinite else { return 0 }
        let clamped = min(max(0.0, value), Double(Int.max / 2))
        return Int(clamped)
    }

    public var formattedAge: String? {
        guard let age = ageSeconds, age.isFinite else { return nil }
        let s = Self.safeNonNegativeInt(age)
        if s < 5 { return "just now" }
        if s < 60 { return "\(s)s ago" }
        if s < 3600 { return "\(s / 60)m ago" }
        if s < 86400 { return "\(s / 3600)h ago" }
        return "\(s / 86400)d ago"
    }

    public static func formatGb(_ bytes: Double) -> String {
        guard bytes.isFinite else { return "0" }
        let gib = max(0.0, bytes / 1_073_741_824.0)
        if gib >= 100 { return String(safeNonNegativeInt(gib.rounded())) }
        let tenths = (gib * 10).rounded() / 10
        return tenths.truncatingRemainder(dividingBy: 1) == 0 ? String(safeNonNegativeInt(tenths)) : String(format: "%.1f", tenths)
    }

    public static func formatUptime(_ seconds: Double) -> String {
        let total = safeNonNegativeInt(seconds)
        let days = total / 86_400
        let hours = (total % 86_400) / 3_600
        let minutes = (total % 3_600) / 60
        if days > 0 {
            return hours > 0 ? "\(days)d \(hours)h" : "\(days)d"
        }
        if hours > 0 {
            return minutes > 0 ? "\(hours)h \(minutes)m" : "\(hours)h"
        }
        if minutes > 0 { return "\(minutes)m" }
        return "< 1m"
    }
}

// MARK: - Events, Snapshots, Tools, gVisor Exec, Launch

public struct HivraComputerEvent: Codable, Sendable, Hashable, Identifiable {
    public var id: String { "\(createdAt)-\(event)" }
    public let event: String
    public let createdAt: String
    public let label: String

    public init(event: String, createdAt: String, label: String) {
        self.event = event
        self.createdAt = createdAt
        self.label = label
    }
}

public struct HivraComputerEventsResponse: Codable, Sendable {
    public let events: [HivraComputerEvent]
}

public struct HivraComputerSnapshot: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let status: String
    public let retentionPolicy: String
    public let createdAt: String
    public let readyAt: String?
    public let lastRestoredAt: String?
    public let restoreCount: Int
    public let error: String?

    public init(
        id: String,
        status: String,
        retentionPolicy: String,
        createdAt: String,
        readyAt: String? = nil,
        lastRestoredAt: String? = nil,
        restoreCount: Int = 0,
        error: String? = nil
    ) {
        self.id = id
        self.status = status
        self.retentionPolicy = retentionPolicy
        self.createdAt = createdAt
        self.readyAt = readyAt
        self.lastRestoredAt = lastRestoredAt
        self.restoreCount = restoreCount
        self.error = error
    }
}

public struct HivraSnapshotsResponse: Codable, Sendable {
    public let snapshots: [HivraComputerSnapshot]
    public let supported: Bool
    public let maximum: Int?
}

public struct HivraToolEnvField: Codable, Sendable, Hashable, Identifiable {
    public var id: String { key }
    public let key: String
    public let label: String?
    public let secret: Bool
    public let required: Bool
    public let placeholder: String?

    public init(
        key: String,
        label: String? = nil,
        secret: Bool = true,
        required: Bool = true,
        placeholder: String? = nil
    ) {
        self.key = key
        self.label = label
        self.secret = secret
        self.required = required
        self.placeholder = placeholder
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        key = c.decodeString(forKeys: ["key", "name"]) ?? ""
        label = c.decodeString(forKeys: ["label"])
        secret = (try? c.decodeIfPresent(Bool.self, forKey: DynamicCodingKey("secret"))) ?? true
        required = (try? c.decodeIfPresent(Bool.self, forKey: DynamicCodingKey("required"))) ?? true
        placeholder = c.decodeString(forKeys: ["placeholder"])
    }
}

public struct HivraCatalogTool: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let description: String
    public let category: String?
    public let envKeys: [String]
    public let envFields: [HivraToolEnvField]

    public init(
        id: String,
        name: String,
        description: String,
        category: String? = nil,
        envKeys: [String] = [],
        envFields: [HivraToolEnvField]? = nil
    ) {
        self.id = id
        self.name = name
        self.description = description
        self.category = category
        if let envFields {
            self.envFields = envFields
            self.envKeys = envKeys.isEmpty ? envFields.map(\.key) : envKeys
        } else {
            self.envKeys = envKeys
            self.envFields = envKeys.map { HivraToolEnvField(key: $0) }
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        id = c.decodeString(forKeys: ["id"]) ?? UUID().uuidString
        name = c.decodeString(forKeys: ["name", "title"]) ?? id
        description = c.decodeString(forKeys: ["description", "tagline"]) ?? ""
        category = c.decodeString(forKeys: ["category"])
        if let fields = try? c.decodeIfPresent([HivraToolEnvField].self, forKey: DynamicCodingKey("env")),
           !fields.isEmpty {
            let validFields = fields.filter { !$0.key.isEmpty }
            envFields = validFields
            envKeys = validFields.map(\.key)
        } else if let keys = try? c.decodeIfPresent([String].self, forKey: DynamicCodingKey("envKeys")),
                  !keys.isEmpty {
            envKeys = keys
            envFields = keys.map { HivraToolEnvField(key: $0) }
        } else if let keys = try? c.decodeIfPresent([String].self, forKey: DynamicCodingKey("requiredEnv")),
                  !keys.isEmpty {
            envKeys = keys
            envFields = keys.map { HivraToolEnvField(key: $0) }
        } else {
            envKeys = []
            envFields = []
        }
    }
}

public enum SandboxCommandTokenizer {
    /// Quote-aware POSIX-like argv tokenizer for direct execve (supports single/double quotes and backslash escapes).
    public static func tokenize(_ input: String) throws -> [String] {
        var args: [String] = []
        var current = ""
        var hasToken = false
        var inSingle = false
        var inDouble = false
        var escaping = false

        for ch in input {
            if escaping {
                current.append(ch)
                hasToken = true
                escaping = false
                continue
            }
            if inSingle {
                if ch == "'" {
                    inSingle = false
                } else {
                    current.append(ch)
                }
                continue
            }
            if inDouble {
                if ch == "\\" {
                    escaping = true
                } else if ch == "\"" {
                    inDouble = false
                } else {
                    current.append(ch)
                }
                continue
            }
            if ch == "\\" {
                escaping = true
                hasToken = true
            } else if ch == "'" {
                inSingle = true
                hasToken = true
            } else if ch == "\"" {
                inDouble = true
                hasToken = true
            } else if ch.isWhitespace {
                if hasToken {
                    args.append(current)
                    current = ""
                    hasToken = false
                }
            } else {
                current.append(ch)
                hasToken = true
            }
        }
        if escaping || inSingle || inDouble {
            throw HivraAPIError.network("Unclosed quote or trailing backslash in command.")
        }
        if hasToken {
            args.append(current)
        }
        return args
    }
}

public struct HivraToolsCatalogResponse: Codable, Sendable {
    public let supported: Bool
    public let reason: String?
    public let tools: [HivraCatalogTool]
}

public struct HivraGvisorExecResult: Codable, Sendable, Hashable {
    public let exitCode: Int?
    public let stdout: String?
    public let stderr: String?
    public let timedOut: Bool?

    public init(exitCode: Int? = nil, stdout: String? = nil, stderr: String? = nil, timedOut: Bool? = nil) {
        self.exitCode = exitCode
        self.stdout = stdout
        self.stderr = stderr
        self.timedOut = timedOut
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        exitCode = c.decodeInt(forKeys: ["exitCode", "exit_code"])
        stdout = c.decodeString(forKeys: ["stdout"])
        stderr = c.decodeString(forKeys: ["stderr"])
        timedOut = c.decodeBool(forKeys: ["timedOut", "timed_out"])
    }
}

public struct HivraGvisorExecEnvelope: Codable, Sendable {
    public let result: HivraGvisorExecResult
}

public struct HivraDeploymentTarget: Encodable, Sendable, Hashable {
    public let mode: String

    public init(mode: String = "hivra-managed") {
        self.mode = mode
    }
}

public struct HivraAgentLaunchRequest: Encodable, Sendable {
    public let launchRequestId: String
    public let type: String
    public let name: String
    public let computerProfile: String?
    public let cpu: Double
    public let ram: Int
    public let browser: Bool
    public let deployment: HivraDeploymentTarget

    public init(
        launchRequestId: String = UUID().uuidString.lowercased(),
        type: String,
        name: String,
        computerProfile: String? = nil,
        cpu: Double,
        ram: Int,
        browser: Bool = false,
        deployment: HivraDeploymentTarget = HivraDeploymentTarget()
    ) {
        self.launchRequestId = launchRequestId
        self.type = type
        self.name = name
        self.computerProfile = computerProfile
        self.cpu = cpu
        self.ram = ram
        self.browser = browser
        self.deployment = deployment
    }
}

// MARK: - Hermes Power-User Console & Detail (`GET /api/instances/[id]/...`)

public struct HermesConsoleOverview: Codable, Sendable, Hashable {
    public let uptime: String
    public let cpu: String
    public let memory: String
    public let network: String
    public let status: String
    public let error: String?

    public init(
        uptime: String,
        cpu: String,
        memory: String,
        network: String,
        status: String,
        error: String? = nil
    ) {
        self.uptime = uptime
        self.cpu = cpu
        self.memory = memory
        self.network = network
        self.status = status
        self.error = error
    }
}

public struct HermesConsoleLogs: Codable, Sendable, Hashable {
    public let logs: String
    public let source: String

    public init(logs: String, source: String) {
        self.logs = logs
        self.source = source
    }
}

public struct HermesInstanceDetail: Codable, Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let status: String
    public let provider: String?
    public let gatewayUrl: String?
    public let publicIpv4: String?
    public let cpuLimit: Double?
    public let ramLimit: Int?
    public let resourceTier: String?
    public let backupsEnabled: Bool
    public let lifecycleState: String?
    public let createdAt: String?

    public init(
        id: String,
        name: String,
        status: String,
        provider: String? = nil,
        gatewayUrl: String? = nil,
        publicIpv4: String? = nil,
        cpuLimit: Double? = nil,
        ramLimit: Int? = nil,
        resourceTier: String? = nil,
        backupsEnabled: Bool = false,
        lifecycleState: String? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.name = name
        self.status = status
        self.provider = provider
        self.gatewayUrl = gatewayUrl
        self.publicIpv4 = publicIpv4
        self.cpuLimit = cpuLimit
        self.ramLimit = ramLimit
        self.resourceTier = resourceTier
        self.backupsEnabled = backupsEnabled
        self.lifecycleState = lifecycleState
        self.createdAt = createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicCodingKey.self)
        id = c.decodeString(forKeys: ["id"]) ?? UUID().uuidString
        name = c.decodeString(forKeys: ["name"]) ?? "Specialist"
        status = c.decodeString(forKeys: ["status"]) ?? "unknown"
        provider = c.decodeString(forKeys: ["provider"])
        gatewayUrl = c.decodeString(forKeys: ["gateway_url", "gatewayUrl"])
        publicIpv4 = c.decodeString(forKeys: ["public_ipv4", "publicIpv4"])
        cpuLimit = c.decodeDouble(forKeys: ["cpu_limit", "cpuLimit"])
        ramLimit = c.decodeInt(forKeys: ["ram_limit", "ramLimit"])
        resourceTier = c.decodeString(forKeys: ["resource_tier", "resourceTier"])
        backupsEnabled = c.decodeBool(forKeys: ["backups_enabled", "backupsEnabled"]) ?? false
        lifecycleState = c.decodeString(forKeys: ["lifecycle_state", "lifecycleState"])
        createdAt = c.decodeString(forKeys: ["created_at", "createdAt"])
    }
}
