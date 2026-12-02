import Foundation
import XCTest
@testable import HivraIOSCore

final class PowerUserAPITests: XCTestCase {
    func testDecodeHivraAgentWithManageCapabilities() throws {
        let json = """
        {
          "id": "ag-1",
          "name": "Dev Box",
          "type": "linux-desktop",
          "computer_profile": "ubuntu-desktop",
          "computer_substrate": "proxmox-kvm",
          "status": "running",
          "cpu": 4,
          "ram": 8,
          "vmid": 142,
          "deployment_mode": "hivra-managed",
          "manageCapabilities": {
            "kind": "computer",
            "variant": "ubuntu-proxmox",
            "placement": { "id": "hivra-cloud", "label": "Hivra Cloud" },
            "rename": { "state": "available" },
            "power": {
              "start": { "state": "blocked", "code": "already_on", "reason": "Already running." },
              "stop": { "state": "available" },
              "restart": { "state": "available" },
              "forceStop": { "state": "available" },
              "forceRestart": { "state": "available" }
            },
            "resize": { "kind": "proxmox-envelope", "cap": { "state": "available" } },
            "usage": { "state": "available" },
            "restorePoints": { "state": "available", "maximum": 5 },
            "destroy": { "cap": { "state": "available" } },
            "details": [
              { "id": "hivra-id", "label": "Hivra ID", "value": "ag-1", "copy": true }
            ],
            "notAvailable": []
          }
        }
        """
        let agent = try JSONDecoder().decode(HivraComputerAgent.self, from: Data(json.utf8))
        XCTAssertEqual(agent.runtimeDisplayName, "Ubuntu Desktop")
        XCTAssertTrue(agent.isComputer)
        XCTAssertFalse(agent.isLinuxSandbox)
        XCTAssertEqual(agent.placementLabel, "Hivra Cloud")
        XCTAssertEqual(agent.manageCapabilities?.power?.stop.isAvailable, true)
        XCTAssertEqual(agent.manageCapabilities?.power?.start.isBlocked, true)
        XCTAssertEqual(agent.manageCapabilities?.restorePoints?.maximum, 5)
        XCTAssertEqual(agent.manageCapabilities?.details.first?.value, "ag-1")
    }

    func testDecodeComputerUsageAndFormatting() throws {
        let json = """
        {
          "supported": true,
          "source": "proxmox",
          "observedAt": "2026-12-01T12:00:00Z",
          "ageSeconds": 12,
          "stale": false,
          "refreshing": false,
          "power": { "observed": "running", "recorded": "running", "matches": true },
          "uptimeSeconds": 90060,
          "cpu": { "percent": 24.5, "vcpus": 4 },
          "memory": { "usedBytes": 2147483648, "maximumBytes": 8589934592, "includesCache": true },
          "disk": { "usedBytes": 12884901888, "sizeBytes": 42949672960, "allocatedBytes": 42949672960, "filesystem": "/", "guestReported": true },
          "notes": []
        }
        """
        let usage = try JSONDecoder().decode(HivraComputerUsage.self, from: Data(json.utf8))
        XCTAssertTrue(usage.supported)
        XCTAssertEqual(usage.formattedUptime, "1d 1h")
        XCTAssertEqual(usage.formattedMemory, "2 / 8 GB")
        XCTAssertEqual(usage.formattedDisk, "12 / 40 GB")
        XCTAssertEqual(usage.formattedAge, "12s ago")
    }

    func testDecodeHermesConsoleOverviewLogsAndDetail() throws {
        let overviewJSON = """
        {"uptime": "3 days", "cpu": "1.25%", "memory": "412MiB / 4GiB", "network": "12MB / 8MB", "status": "running"}
        """
        let overview = try JSONDecoder().decode(HermesConsoleOverview.self, from: Data(overviewJSON.utf8))
        XCTAssertEqual(overview.status, "running")
        XCTAssertEqual(overview.cpu, "1.25%")

        let logsJSON = """
        {"logs": "line1\\nline2", "source": "/root/.hermes/logs/agent.log"}
        """
        let logs = try JSONDecoder().decode(HermesConsoleLogs.self, from: Data(logsJSON.utf8))
        XCTAssertEqual(logs.source, "/root/.hermes/logs/agent.log")
        XCTAssertTrue(logs.logs.contains("line2"))

        let detailJSON = """
        {"id": "inst-9", "name": "Bea", "status": "running", "provider": "venice", "cpu_limit": 2, "ram_limit": 4096, "resource_tier": "operator", "backups_enabled": true}
        """
        let detail = try JSONDecoder().decode(HermesInstanceDetail.self, from: Data(detailJSON.utf8))
        XCTAssertEqual(detail.id, "inst-9")
        XCTAssertEqual(detail.ramLimit, 4096)
        XCTAssertTrue(detail.backupsEnabled)
    }

    func testPowerUserAPIClientCalls() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PowerMockURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = HivraAPIClient(environment: .canary, session: session) { "tok-power" }

        PowerMockURLProtocol.handler = { request in
            let url = request.url!
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer tok-power")
            if url.path == "/api/instances/inst-1/rename", request.httpMethod == "PATCH" {
                let data = Data(#"{"success":true,"data":{"name":"Bea Prime"}}"#.utf8)
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
            }
            if url.path == "/api/hivra/agents/ag-1/gvisor/exec", request.httpMethod == "POST" {
                let data = Data(#"{"success":true,"data":{"result":{"exitCode":0,"stdout":"ok\n","stderr":""}}}"#.utf8)
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
            }
            if url.path == "/api/hivra/agents/ag-1/action", request.httpMethod == "POST" {
                let data = Data(#"{"success":true,"data":{"status":"stopped"}}"#.utf8)
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
            }
            XCTFail("Unexpected request: \(request.httpMethod ?? "") \(url.path)")
            return (HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!, Data())
        }

        let renamed = try await client.renameInstance(id: "inst-1", name: "Bea Prime")
        XCTAssertEqual(renamed, "Bea Prime")

        let execRes = try await client.execGvisorCommand(id: "ag-1", argv: ["echo", "ok"])
        XCTAssertEqual(execRes.exitCode, 0)
        XCTAssertEqual(execRes.stdout, "ok\n")

        try await client.performHivraAgentAction(id: "ag-1", action: "stop")
    }
}

private final class PowerMockURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler else { return }
        do {
            let (resp, data) = try handler(request)
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
