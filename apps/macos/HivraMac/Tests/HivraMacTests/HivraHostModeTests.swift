import Foundation
import Testing
@testable import HivraMacCore

@Test func lanDiscoveryCodecRoundTripsDiscoverProbeAndHostBeacon() throws {
    let probeData = try #require(HivraLanDiscoveryCodec.encodeDiscoverProbe(nonce: "abc123"))
    let probeObj = try JSONSerialization.jsonObject(with: probeData) as? [String: Any]
    #expect(probeObj?["protocol"] as? String == "hivra-lan-v1")
    #expect(probeObj?["type"] as? String == "discover")
    #expect(probeObj?["nonce"] as? String == "abc123")

    let beaconJson = """
    {
      "protocol": "hivra-lan-v1",
      "type": "host-beacon",
      "nonce": "abc123",
      "nodeId": "node-win-01",
      "name": "Old-Laptop",
      "hostname": "old-laptop",
      "platform": "windows",
      "arch": "x64",
      "daemonPort": 41235,
      "sshPort": 22,
      "pairingHint": "AB**-**34",
      "capabilities": {
        "cpuCores": 8,
        "memoryGb": 16,
        "dockerAvailable": true,
        "wslAvailable": true,
        "lidClosedAwake": true
      }
    }
    """
    let host = try #require(
        HivraLanDiscoveryCodec.decodeHostBeacon(
            Data(beaconJson.utf8),
            expectedNonce: "abc123",
            senderAddress: "192.168.1.42"
        )
    )
    #expect(host.nodeId == "node-win-01")
    #expect(host.name == "Old-Laptop")
    #expect(host.address == "192.168.1.42")
    #expect(host.capabilities.lidClosedAwake == true)

    let mismatched = HivraLanDiscoveryCodec.decodeHostBeacon(
        Data(beaconJson.utf8),
        expectedNonce: "other-nonce",
        senderAddress: "192.168.1.42"
    )
    #expect(mismatched == nil)
}

@Test func pairingCodeMaskingHidesMiddleCharacters() {
    #expect(HivraLanDiscoveryCodec.maskPairingCode("ABCD-1234") == "AB**-**34")
    #expect(HivraMacPowerPolicy.keepAwakeArguments == ["-s", "-i"])
}
