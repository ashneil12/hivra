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

    @discardableResult
    func handleDeepLink(_ url: URL) -> Bool {
        guard let request = HivraHostDeepLinkParser.parse(url) else { return false }
        Task { @MainActor in
            await enableAndClaim(request)
        }
        return true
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
                settings = synced
                lidClosedAwake = synced.lidClosedAwake
                identity.settings = synced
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

    private func saveIdentity() {
        let url = Self.identityFileURL()
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(identity) {
            try? data.write(to: url, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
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
