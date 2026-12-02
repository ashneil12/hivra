import Darwin
import Foundation
import HivraMacCore

@MainActor
final class HivraHostModeManager: ObservableObject {
    @Published private(set) var hostModeEnabled = false
    @Published private(set) var scanning = false
    @Published private(set) var discoveredHosts: [HivraDiscoveredLanHost] = []
    @Published private(set) var statusMessage: String?

    private var caffeinateProcess: Process?

    func toggleHostMode(_ enabled: Bool) {
        if enabled {
            enableHostMode()
        } else {
            disableHostMode()
        }
    }

    func enableHostMode() {
        guard !hostModeEnabled else { return }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: HivraMacPowerPolicy.keepAwakeExecutable)
        process.arguments = HivraMacPowerPolicy.keepAwakeArguments
        do {
            try process.run()
            caffeinateProcess = process
            hostModeEnabled = true
            statusMessage = "Host Mode active (AC keep-awake via caffeinate -s -i; display may sleep)."
        } catch {
            statusMessage = "Could not start keep-awake policy: \(error.localizedDescription)"
        }
    }

    func disableHostMode() {
        if let process = caffeinateProcess, process.isRunning {
            process.terminate()
        }
        caffeinateProcess = nil
        hostModeEnabled = false
        statusMessage = "Host Mode stopped; normal sleep restored."
    }

    func scanLocalNetwork() {
        guard !scanning else { return }
        scanning = true
        statusMessage = "Scanning Wi-Fi for nearby Hivra Host laptops…"

        Task.detached(priority: .userInitiated) {
            let found = Self.performUdpLanScan(timeoutSeconds: 1.5)
            await MainActor.run {
                self.discoveredHosts = found
                self.scanning = false
                self.statusMessage = found.isEmpty
                    ? "No nearby Hivra Hosts found. Enable Host Mode on your spare PC/Mac and scan again."
                    : "Found \(found.count) nearby Hivra Host\(found.count == 1 ? "" : "s")."
            }
        }
    }

    private nonisolated static func performUdpLanScan(timeoutSeconds: Double) -> [HivraDiscoveredLanHost] {
        let fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
        guard fd >= 0 else { return [] }
        defer { Darwin.close(fd) }

        var broadcast: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &broadcast, socklen_t(MemoryLayout<Int32>.size))

        var tv = timeval(tv_sec: 0, tv_usec: 150_000)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        let nonce = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16)
        guard let probe = HivraLanDiscoveryCodec.encodeDiscoverProbe(nonce: String(nonce)) else {
            return []
        }

        for target in [HivraLanDiscoveryCodec.multicastAddress, "255.255.255.255", "127.0.0.1"] {
            var addr = sockaddr_in()
            addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            addr.sin_family = sa_family_t(AF_INET)
            addr.sin_port = HivraLanDiscoveryCodec.defaultDiscoveryPort.bigEndian
            _ = target.withCString { inet_pton(AF_INET, $0, &addr.sin_addr) }
            probe.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                withUnsafePointer(to: &addr) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                        _ = sendto(fd, base, probe.count, 0, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
                    }
                }
            }
        }

        let deadline = Date().addingTimeInterval(timeoutSeconds)
        var found: [String: HivraDiscoveredLanHost] = [:]
        var buffer = [UInt8](repeating: 0, count: 4096)

        while Date() < deadline {
            var sender = sockaddr_in()
            var senderLen = socklen_t(MemoryLayout<sockaddr_in>.size)
            let received = withUnsafeMutablePointer(to: &sender) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    recvfrom(fd, &buffer, buffer.count, 0, sockPtr, &senderLen)
                }
            }
            if received <= 0 { continue }
            var ipBuf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            inet_ntop(AF_INET, &sender.sin_addr, &ipBuf, socklen_t(INET_ADDRSTRLEN))
            let senderIp = String(decoding: ipBuf.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), as: UTF8.self)
            let data = Data(buffer[0..<received])
            if let host = HivraLanDiscoveryCodec.decodeHostBeacon(
                data,
                expectedNonce: String(nonce),
                senderAddress: senderIp
            ) {
                found[host.nodeId] = host
            }
        }

        return found.values.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    }
}
