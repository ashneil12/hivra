import AppKit
import Darwin
import Foundation
import HivraMacCore

extension Notification.Name {
    static let hivraHostEnableDeepLink = Notification.Name("cloud.hivra.mac.hostEnableDeepLink")
}

private struct HivraPersistedHostIdentity: Codable {
    var nodeId: String
    var name: String
    var pairedHubUrl: String?
    var heartbeatToken: String?
    var settings: HivraHostSettings?
}

private struct HivraPolledCommand: Decodable {
    let id: String
    let kind: String
    let command: String
    let cwd: String?
    let timeoutSeconds: Int?
}

private struct HivraPollEnvelope: Decodable {
    struct DataPayload: Decodable {
        let ok: Bool?
        let settings: HivraHostSettings?
        let command: HivraPolledCommand?
    }
    let data: DataPayload?
}

@MainActor
final class HivraHostModeManager: ObservableObject {
    @Published var isHostModeEnabled: Bool = false
    @Published var lidClosedAwake: Bool = true
    @Published var settings: HivraHostSettings = HivraHostSettings()
    @Published var pairedHubUrl: String?
    @Published var isScanning: Bool = false
    @Published var discoveredHosts: [HivraDiscoveredLanHost] = []
    @Published var statusMessage: String = "Host Mode is off."

    private var caffeinateProcess: Process?
    private var pollTask: Task<Void, Never>?
    nonisolated(unsafe) private var deepLinkObserver: NSObjectProtocol?
    private var identity: HivraPersistedHostIdentity

    init() {
        self.identity = Self.loadOrCreateIdentity()
        self.pairedHubUrl = identity.pairedHubUrl
        if let savedSettings = identity.settings {
            self.settings = savedSettings
            self.lidClosedAwake = savedSettings.lidClosedAwake
        }
        deepLinkObserver = NotificationCenter.default.addObserver(
            forName: .hivraHostEnableDeepLink,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let url = note.object as? URL else { return }
            Task { @MainActor in
                _ = self?.handleDeepLink(url)
            }
        }
    }

    deinit {
        pollTask?.cancel()
        if let deepLinkObserver {
            NotificationCenter.default.removeObserver(deepLinkObserver)
        }
        if let proc = caffeinateProcess, proc.isRunning {
            proc.terminate()
        }
    }

    private func confirmNativeAction(title: String, message: String, confirmLabel: String) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: confirmLabel)
        alert.addButton(withTitle: "Cancel")
        NSApp.activate(ignoringOtherApps: true)
        return alert.runModal() == .alertFirstButtonReturn
    }

    @discardableResult
    func handleDeepLink(_ url: URL) -> Bool {
        if let request = HivraHostDeepLinkParser.parse(url) {
            Task { @MainActor in
                let hostLabel = request.name ?? identity.name
                let caps = [
                    request.settings.allowRemoteCommands ? "remote terminal commands" : nil,
                    request.settings.allowScreenStream ? "desktop screen capture" : nil,
                    request.settings.allowAgents ? "coding-agent access" : nil,
                ].compactMap { $0 }.joined(separator: ", ")
                let confirmed = confirmNativeAction(
                    title: "Enable Hivra Host Mode?",
                    message: "Pair \(hostLabel) with \(request.hubURL.absoluteString)?\n\nRequested permissions: \(caps.isEmpty ? "none" : caps).",
                    confirmLabel: "Enable Host Mode"
                )
                guard confirmed else {
                    statusMessage = "Host Mode pairing cancelled."
                    return
                }
                await enableAndClaim(request)
            }
            return true
        }
        if let agentsReq = HivraHostDeepLinkParser.parseAgentsConnect(url) {
            Task { @MainActor in
                let confirmed = confirmNativeAction(
                    title: "Connect Coding Agents to Hivra?",
                    message: "Sign in your local Hivra CLI (~/.hivra/cli.json) and add the Hivra MCP server for \(agentsReq.hubURL.absoluteString)?",
                    confirmLabel: "Connect Agents"
                )
                guard confirmed else {
                    statusMessage = "Coding-agent connection cancelled."
                    return
                }
                await connectCodingAgents(agentsReq)
            }
            return true
        }
        return false
    }

    func connectCodingAgents(_ request: HivraAgentsConnectRequest) async {
        statusMessage = "Connecting your coding agents to Hivra..."
        let hubBase = request.hubURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let exchangeURL = URL(string: "\(hubBase)/api/cli/auth/exchange") else {
            statusMessage = "Invalid Hivra hub URL for coding-agent setup."
            return
        }

        let outcome: Result<[String], Error> = await Task.detached(priority: .utility) {
            var urlReq = URLRequest(url: exchangeURL)
            urlReq.httpMethod = "POST"
            urlReq.timeoutInterval = 15
            urlReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let reqBody: [String: String] = ["code": request.exchangeCode, "label": "Hivra Mac App"]
            urlReq.httpBody = try? JSONSerialization.data(withJSONObject: reqBody)
            do {
                let (data, response) = try await URLSession.shared.data(for: urlReq)
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    return .failure(NSError(domain: "HivraAgents", code: 1, userInfo: [NSLocalizedDescriptionKey: "Connect code expired or already used."]))
                }
                guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    return .failure(NSError(domain: "HivraAgents", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid hub response."]))
                }
                let payload = (root["data"] as? [String: Any]) ?? root
                guard let token = payload["token"] as? String, !token.isEmpty else {
                    return .failure(NSError(domain: "HivraAgents", code: 3, userInfo: [NSLocalizedDescriptionKey: "Hub did not issue a CLI token."]))
                }
                let connected = try Self.installCodingAgentsConfig(hubUrl: hubBase, token: token)
                return .success(connected)
            } catch {
                return .failure(error)
            }
        }.value

        switch outcome {
        case .success(let connected):
            if connected.isEmpty {
                statusMessage = "Saved Hivra credentials (~/.hivra/cli.json). Open T3 Code, Claude Code, Codex, or Cursor and run hivra agents install."
            } else {
                statusMessage = "Connected Hivra MCP to: \(connected.joined(separator: ", "))."
            }
        case .failure(let error):
            statusMessage = "Could not connect coding agents: \(error.localizedDescription)"
        }
    }

    func enableAndClaim(_ request: HivraHostEnableRequest) async {
        settings = request.settings
        lidClosedAwake = request.settings.lidClosedAwake
        if let customName = request.name {
            identity.name = customName
        }
        identity.settings = settings
        saveIdentity()

        if lidClosedAwake {
            startCaffeinate()
        }
        isHostModeEnabled = true
        statusMessage = "Connecting this Mac to Hivra…"

        do {
            var claimURL = request.hubURL
            claimURL.appendPathComponent("api/infrastructure/lan-hosts/claim")
            var req = URLRequest(url: claimURL)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("Bearer \(request.claimToken)", forHTTPHeaderField: "Authorization")
            req.timeoutInterval = 15

            let payload: [String: Any] = [
                "nodeId": identity.nodeId,
                "name": identity.name,
                "hostname": Host.current().localizedName ?? ProcessInfo.processInfo.hostName,
                "platform": "darwin",
                "arch": Self.archString(),
                "lanAddresses": Self.localLanIPv4Addresses(),
                "daemonPort": Int(HivraLanDiscoveryCodec.defaultDaemonPort),
                "sshPort": 22,
                "capabilities": Self.localCapabilities(lidClosed: lidClosedAwake),
            ]
            req.httpBody = try JSONSerialization.data(withJSONObject: payload)

            let (data, response) = try await URLSession.shared.data(for: req)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                statusMessage = "Could not connect to Hivra (claim token expired or invalid)."
                return
            }
            let body = (json["data"] as? [String: Any]) ?? json
            guard let token = body["heartbeatToken"] as? String, token.hasPrefix("hvn_") else {
                statusMessage = "Hivra did not return a host token."
                return
            }

            let origin = request.hubURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            identity.pairedHubUrl = origin
            identity.heartbeatToken = token
            identity.settings = settings
            saveIdentity()
            pairedHubUrl = origin
            startPollingLoop()
            statusMessage = "Connected to Hivra. Close the lid and keep this Mac plugged in."
        } catch {
            statusMessage = "Could not connect to Hivra: \(error.localizedDescription)"
        }
    }

    func toggleHostMode() {
        if isHostModeEnabled {
            disableHostMode()
        } else {
            enableHostMode()
        }
    }

    func enableHostMode() {
        if lidClosedAwake {
            startCaffeinate()
        }
        isHostModeEnabled = true
        if identity.pairedHubUrl != nil && identity.heartbeatToken != nil {
            startPollingLoop()
            statusMessage = "Host Mode active & connected to Hivra. Keep plugged in with lid closed."
        } else {
            statusMessage = "Host Mode active locally (caffeinate -s -i). Click 'Turn this computer into a Hivra Host' in Hivra to link to your account."
        }
    }

    func disableHostMode() {
        pollTask?.cancel()
        pollTask = nil
        if let proc = caffeinateProcess, proc.isRunning {
            proc.terminate()
        }
        caffeinateProcess = nil
        isHostModeEnabled = false
        statusMessage = "Host Mode stopped. Normal sleep behavior restored."
    }

    private func startCaffeinate() {
        if let proc = caffeinateProcess, proc.isRunning { return }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/caffeinate")
        proc.arguments = HivraMacPowerPolicy.keepAwakeArguments
        proc.standardOutput = Pipe()
        proc.standardError = Pipe()
        do {
            try proc.run()
            caffeinateProcess = proc
        } catch {
            statusMessage = "Could not start caffeinate: \(error.localizedDescription)"
        }
    }

    private func startPollingLoop() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pollOnce()
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    private func pollOnce() async {
        guard let hubBase = identity.pairedHubUrl,
              let token = identity.heartbeatToken,
              let pollURL = URL(string: "\(hubBase)/api/infrastructure/lan-hosts/poll") else {
            return
        }

        var req = URLRequest(url: pollURL)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 15

        let body: [String: Any] = [
            "nodeId": identity.nodeId,
            "lanAddresses": Self.localLanIPv4Addresses(),
            "daemonPort": Int(HivraLanDiscoveryCodec.defaultDaemonPort),
            "capabilities": Self.localCapabilities(lidClosed: lidClosedAwake),
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)

        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return }
            let decoded = try JSONDecoder().decode(HivraPollEnvelope.self, from: data)
            if let synced = decoded.data?.settings {
                // Local safety toggles act as a hard ceiling: a remote hub can restrict
                // permissions, never silently re-enable locally disabled execution or screen capture.
                var clamped = synced
                clamped.allowRemoteCommands = settings.allowRemoteCommands && synced.allowRemoteCommands
                clamped.allowScreenStream = settings.allowScreenStream && synced.allowScreenStream
                clamped.allowAgents = settings.allowAgents && synced.allowAgents
                settings = clamped
                lidClosedAwake = clamped.lidClosedAwake
                identity.settings = clamped
                saveIdentity()
            }
            if let cmd = decoded.data?.command {
                await executeAndReport(command: cmd, hubBase: hubBase, token: token)
            }
        } catch {
            // Retry on next poll tick.
        }
    }

    private func executeAndReport(command: HivraPolledCommand, hubBase: String, token: String) async {
        let currentSettings = settings
        let bodyData: Data? = await Task.detached(priority: .utility) { () -> Data? in
            let dict: [String: Any]
            switch command.kind {
            case "shell":
                if !currentSettings.allowRemoteCommands {
                    dict = ["status": "failed", "exitCode": 1, "stdout": "", "stderr": "Remote commands disabled on this Mac."]
                } else {
                    dict = Self.runShellCommand(command.command, cwd: command.cwd, timeoutSeconds: command.timeoutSeconds ?? 60)
                }
            case "screenshot":
                if !currentSettings.allowScreenStream {
                    dict = ["status": "failed", "exitCode": 1, "stdout": "", "stderr": "Screen capture disabled on this Mac."]
                } else {
                    dict = Self.captureScreenJPEG()
                }
            case "desktop_stream_info":
                dict = [
                    "status": "completed",
                    "exitCode": 0,
                    "stdout": "",
                    "stderr": "",
                    "resultJson": [
                        "sunshineAvailable": Self.isSunshineAvailable(),
                        "sunshinePort": 47990,
                        "screenCaptureAvailable": true,
                        "lanAddresses": Self.localLanIPv4Addresses(),
                    ],
                ]
            default:
                dict = ["status": "completed", "exitCode": 0, "stdout": "ok", "stderr": ""]
            }
            return try? JSONSerialization.data(withJSONObject: dict)
        }.value

        guard let bodyData,
              let resultURL = URL(string: "\(hubBase)/api/infrastructure/lan-hosts/commands/\(command.id)/result") else {
            return
        }
        var req = URLRequest(url: resultURL)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 20
        req.httpBody = bodyData
        _ = try? await URLSession.shared.data(for: req)
    }

    private nonisolated static func runShellCommand(_ cmd: String, cwd: String?, timeoutSeconds: Int) -> [String: Any] {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
        proc.arguments = ["-lc", cmd]
        if let cwd, !cwd.isEmpty {
            proc.currentDirectoryURL = URL(fileURLWithPath: cwd)
        }
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        do {
            try proc.run()
            let deadline = Date().addingTimeInterval(TimeInterval(max(5, min(300, timeoutSeconds))))
            while proc.isRunning && Date() < deadline {
                usleep(50_000)
            }
            var timedOut = false
            if proc.isRunning {
                timedOut = true
                proc.terminate()
            }
            proc.waitUntilExit()
            let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
            let stdout = String(String(decoding: outData, as: UTF8.self).prefix(65536))
            let stderr = String(String(decoding: errData, as: UTF8.self).prefix(65536))
            let exitCode = Int(proc.terminationStatus)
            return [
                "status": timedOut ? "timed_out" : (exitCode == 0 ? "completed" : "failed"),
                "exitCode": exitCode,
                "stdout": stdout,
                "stderr": stderr,
            ]
        } catch {
            return ["status": "failed", "exitCode": 1, "stdout": "", "stderr": error.localizedDescription]
        }
    }

    private nonisolated static func captureScreenJPEG() -> [String: Any] {
        let tmpRaw = FileManager.default.temporaryDirectory.appendingPathComponent("hivra-screen-\(UUID().uuidString).jpg")
        defer { try? FileManager.default.removeItem(at: tmpRaw) }
        let cap = Process()
        cap.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        cap.arguments = ["-x", "-t", "jpg", tmpRaw.path]
        do {
            try cap.run()
            cap.waitUntilExit()
            guard cap.terminationStatus == 0 else {
                return ["status": "failed", "exitCode": Int(cap.terminationStatus), "stdout": "", "stderr": "macOS Screen Recording permission is needed for Hivra to capture the desktop."]
            }
            let sips = Process()
            sips.executableURL = URL(fileURLWithPath: "/usr/bin/sips")
            sips.arguments = ["-Z", "1280", "-s", "formatOptions", "60", tmpRaw.path]
            try? sips.run()
            sips.waitUntilExit()

            let data = try Data(contentsOf: tmpRaw)
            let b64 = data.base64EncodedString()
            return [
                "status": "completed",
                "exitCode": 0,
                "stdout": "",
                "stderr": "",
                "resultJson": [
                    "imageDataUrl": "data:image/jpeg;base64,\(b64)",
                    "bytes": data.count,
                ],
            ]
        } catch {
            return ["status": "failed", "exitCode": 1, "stdout": "", "stderr": error.localizedDescription]
        }
    }

    private nonisolated static func installCodingAgentsConfig(hubUrl: String, token: String) throws -> [String] {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser

        let hivraDir = home.appendingPathComponent(".hivra", isDirectory: true)
        try fm.createDirectory(at: hivraDir, withIntermediateDirectories: true)
        let cliFile = hivraDir.appendingPathComponent("cli.json")
        let cliPayload: [String: Any] = ["url": hubUrl, "token": token]
        let cliData = try JSONSerialization.data(withJSONObject: cliPayload, options: [.prettyPrinted, .sortedKeys])
        try Self.writePrivateFileAtomic(cliData, to: cliFile)

        let mcpEntry: [String: Any] = [
            "command": "npx",
            "args": ["-y", "@hivra/cli", "mcp"],
        ]

        func upsertJsonMcp(at url: URL) throws {
            try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            var root: [String: Any] = [:]
            if let existing = try? Data(contentsOf: url),
               let parsed = try? JSONSerialization.jsonObject(with: existing) as? [String: Any] {
                root = parsed
            }
            var servers = (root["mcpServers"] as? [String: Any]) ?? [:]
            servers["hivra"] = mcpEntry
            root["mcpServers"] = servers
            let out = try JSONSerialization.data(withJSONObject: root, options: [.prettyPrinted, .sortedKeys])
            try out.write(to: url, options: .atomic)
        }

        func upsertCodexToml(at url: URL) throws {
            try fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            let existing = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
            var kept: [String] = []
            var skipping = false
            for line in existing.components(separatedBy: .newlines) {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.hasPrefix("[") && trimmed.hasSuffix("]") {
                    skipping = trimmed == "[mcp_servers.hivra]"
                }
                if !skipping { kept.append(line) }
            }
            while kept.last?.trimmingCharacters(in: .whitespaces).isEmpty == true {
                kept.removeLast()
            }
            let block = "[mcp_servers.hivra]\ncommand = \"npx\"\nargs = [\"-y\", \"@hivra/cli\", \"mcp\"]\n"
            let merged = kept.isEmpty ? block : kept.joined(separator: "\n") + "\n\n" + block
            try merged.write(to: url, atomically: true, encoding: .utf8)
        }

        var connected: [String] = []

        // T3 Code
        let t3AppSupport = home.appendingPathComponent("Library/Application Support/T3 Code", isDirectory: true)
        let t3Dot = home.appendingPathComponent(".t3", isDirectory: true)
        if fm.fileExists(atPath: t3AppSupport.path) {
            try? upsertJsonMcp(at: t3AppSupport.appendingPathComponent("mcp.json"))
            connected.append("T3 Code")
        } else if fm.fileExists(atPath: t3Dot.path) {
            try? upsertJsonMcp(at: t3Dot.appendingPathComponent("mcp.json"))
            connected.append("T3 Code")
        }

        // Claude Code
        let claudeJson = home.appendingPathComponent(".claude.json")
        let claudeDir = home.appendingPathComponent(".claude", isDirectory: true)
        if fm.fileExists(atPath: claudeJson.path) || fm.fileExists(atPath: claudeDir.path) {
            try? upsertJsonMcp(at: claudeJson)
            connected.append("Claude Code")
        }

        // Codex
        let codexDir = home.appendingPathComponent(".codex", isDirectory: true)
        if fm.fileExists(atPath: codexDir.path) {
            try? upsertCodexToml(at: codexDir.appendingPathComponent("config.toml"))
            connected.append("Codex")
        }

        // Cursor
        let cursorDir = home.appendingPathComponent(".cursor", isDirectory: true)
        if fm.fileExists(atPath: cursorDir.path) {
            try? upsertJsonMcp(at: cursorDir.appendingPathComponent("mcp.json"))
            connected.append("Cursor")
        }

        // Windsurf
        let windsurfDir = home.appendingPathComponent(".codeium/windsurf", isDirectory: true)
        if fm.fileExists(atPath: windsurfDir.path) {
            try? upsertJsonMcp(at: windsurfDir.appendingPathComponent("mcp_config.json"))
            connected.append("Windsurf")
        }

        // Antigravity
        let agyDir = home.appendingPathComponent(".gemini/antigravity", isDirectory: true)
        if fm.fileExists(atPath: agyDir.path) {
            try? upsertJsonMcp(at: agyDir.appendingPathComponent("mcp_config.json"))
            connected.append("Antigravity")
        }

        let skillText = """
        ---
        name: hivra-hub
        description: Discover, connect, and run commands across your paired home laptops and Hivra Cloud computers via Hivra MCP.
        ---

        # Hivra Computers & Spare-Laptop Hosts

        Use the connected `hivra` MCP server to list computers (`hivra_list_computers`), run shell commands on paired home laptops (`hivra_exec_on_host`), run commands inside Hivra Cloud computers (`hivra_exec_on_computer`), and inspect screens (`hivra_capture_host_screen`).
        """
        let universalSkill = home.appendingPathComponent(".agents/skills/hivra-hub/SKILL.md")
        try? fm.createDirectory(at: universalSkill.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? skillText.write(to: universalSkill, atomically: true, encoding: .utf8)
        if fm.fileExists(atPath: claudeDir.path) {
            let claudeSkill = claudeDir.appendingPathComponent("skills/hivra-hub/SKILL.md")
            try? fm.createDirectory(at: claudeSkill.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? skillText.write(to: claudeSkill, atomically: true, encoding: .utf8)
        }

        return connected
    }

    private nonisolated static func isSunshineAvailable() -> Bool {
        FileManager.default.fileExists(atPath: "/Applications/Sunshine.app") ||
            FileManager.default.fileExists(atPath: "/opt/homebrew/bin/sunshine")
    }

    private nonisolated static func archString() -> String {
        #if arch(arm64)
        return "arm64"
        #else
        return "x64"
        #endif
    }

    private nonisolated static func localCapabilities(lidClosed: Bool) -> [String: Any] {
        let memGb = Double(ProcessInfo.processInfo.physicalMemory) / (1024 * 1024 * 1024)
        return [
            "cpuCores": ProcessInfo.processInfo.processorCount,
            "memoryGb": (memGb * 10).rounded() / 10,
            "dockerAvailable": FileManager.default.fileExists(atPath: "/usr/local/bin/docker") ||
                FileManager.default.fileExists(atPath: "/opt/homebrew/bin/docker"),
            "wslAvailable": false,
            "lidClosedAwake": lidClosed,
            "sunshineAvailable": isSunshineAvailable(),
            "screenCaptureAvailable": true,
        ]
    }

    private nonisolated static func localLanIPv4Addresses() -> [String] {
        var result: [String] = []
        var ifaddr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return result }
        defer { freeifaddrs(ifaddr) }
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            let flags = Int32(current.pointee.ifa_flags)
            if (flags & IFF_UP) != 0 && (flags & IFF_LOOPBACK) == 0,
               let addr = current.pointee.ifa_addr,
               addr.pointee.sa_family == UInt8(AF_INET) {
                var sin = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                inet_ntop(AF_INET, &sin.sin_addr, &buf, socklen_t(INET_ADDRSTRLEN))
                let ip = String(decoding: buf.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
                if !ip.isEmpty && !result.contains(ip) { result.append(ip) }
            }
            cursor = current.pointee.ifa_next
        }
        return result
    }

    private static func identityFileURL() -> URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".hivra/host-node/identity.json")
    }

    private static func loadOrCreateIdentity() -> HivraPersistedHostIdentity {
        let url = identityFileURL()
        if let data = try? Data(contentsOf: url),
           let decoded = try? JSONDecoder().decode(HivraPersistedHostIdentity.self, from: data),
           !decoded.nodeId.isEmpty {
            return decoded
        }
        return HivraPersistedHostIdentity(
            nodeId: "node-\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())",
            name: Host.current().localizedName ?? ProcessInfo.processInfo.hostName,
            pairedHubUrl: nil,
            heartbeatToken: nil,
            settings: HivraHostSettings()
        )
    }

    private nonisolated static func writePrivateFileAtomic(_ data: Data, to url: URL) throws {
        let dir = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmp = dir.appendingPathComponent(".\(url.lastPathComponent).tmp.\(UUID().uuidString)")
        let fd = Darwin.open(tmp.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        defer { Darwin.close(fd) }
        try data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var written = 0
            while written < rawBuf.count {
                let n = Darwin.write(fd, base.advanced(by: written), rawBuf.count - written)
                if n < 0 {
                    unlink(tmp.path)
                    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
                }
                written += n
            }
        }
        if Darwin.rename(tmp.path, url.path) != 0 {
            let err = Int(errno)
            unlink(tmp.path)
            throw NSError(domain: NSPOSIXErrorDomain, code: err)
        }
    }

    private func saveIdentity() {
        let url = Self.identityFileURL()
        if let data = try? JSONEncoder().encode(identity) {
            try? Self.writePrivateFileAtomic(data, to: url)
        }
    }

    func scanLocalNetwork() {
        guard !isScanning else { return }
        isScanning = true
        statusMessage = "Scanning Wi-Fi for Hivra computers…"

        Task.detached(priority: .userInitiated) {
            let found = Self.performUdpLanScan(timeoutSeconds: 1.5)
            await MainActor.run {
                self.discoveredHosts = found
                self.isScanning = false
                if found.isEmpty {
                    self.statusMessage = self.isHostModeEnabled
                        ? "Host Mode active. No other Hivra computers found on Wi-Fi yet."
                        : "No nearby Hivra computers found yet. Open Hivra on your spare laptop and enable Host Mode."
                } else {
                    self.statusMessage = "Found \(found.count) Hivra computer(s) on your local network."
                }
            }
        }
    }

    private nonisolated static func performUdpLanScan(timeoutSeconds: Double) -> [HivraDiscoveredLanHost] {
        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { Darwin.close(fd) }

        var broadcast: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &broadcast, socklen_t(MemoryLayout<Int32>.size))

        var tv = timeval(tv_sec: 0, tv_usec: 250_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        let nonce = String(UUID().uuidString.prefix(16)).lowercased()
        guard let probe = HivraLanDiscoveryCodec.encodeDiscoverProbe(nonce: nonce) else { return [] }

        for targetIP in [HivraLanDiscoveryCodec.multicastAddress, "255.255.255.255", "127.0.0.1"] {
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = HivraLanDiscoveryCodec.defaultDiscoveryPort.bigEndian
            inet_pton(AF_INET, targetIP, &addr.sin_addr)

            probe.withUnsafeBytes { rawBuf in
                withUnsafePointer(to: &addr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                        _ = Darwin.sendto(fd, rawBuf.baseAddress, probe.count, 0, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
        }

        let deadline = Date().addingTimeInterval(timeoutSeconds)
        var foundById: [String: HivraDiscoveredLanHost] = [:]
        var buffer = [UInt8](repeating: 0, count: 4096)

        while Date() < deadline {
            var sender = sockaddr_in()
            var senderLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let received = withUnsafeMutablePointer(to: &sender) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.recvfrom(fd, &buffer, buffer.count, 0, sockPtr, &senderLen)
                }
            }
            if received <= 0 { continue }

            var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            inet_ntop(AF_INET, &sender.sin_addr, &ipBuf, socklen_t(INET_ADDRSTRLEN))
            let senderIp = String(decoding: ipBuf.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
            let data = Data(buffer[0..<received])
            if let host = HivraLanDiscoveryCodec.decodeHostBeacon(
                data,
                expectedNonce: nonce,
                senderAddress: senderIp
            ) {
                foundById[host.nodeId] = host
            }
        }

        return Array(foundById.values).sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
}
