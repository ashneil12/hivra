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


    @Test func deepLinkParserAcceptsHttpsAndPrivateLanAndRejectsPublicHttp() {
        let validCloud = URL(string: "hivra://host/enable?hub=https%3A%2F%2Fhivra.cloud&claim=hvc_valid_claim_token_12345&lid_closed=1&commands=1&screen=0&name=Spare%20Mac")!
        let parsed = HivraHostDeepLinkParser.parse(validCloud)
        #expect(parsed != nil)
        #expect(parsed?.hubURL.absoluteString == "https://hivra.cloud")
        #expect(parsed?.claimToken == "hvc_valid_claim_token_12345")
        #expect(parsed?.settings.lidClosedAwake == true)
        #expect(parsed?.settings.allowRemoteCommands == true)
        #expect(parsed?.settings.allowScreenStream == false)
        #expect(parsed?.name == "Spare Mac")

        let validLocal = URL(string: "hivra://host/enable?hub=http%3A%2F%2F127.0.0.1%3A3000&claim=hvc_local_token_12345")!
        #expect(HivraHostDeepLinkParser.parse(validLocal) != nil)

        let insecurePublic = URL(string: "hivra://host/enable?hub=http%3A%2F%2Fexample.com&claim=hvc_public_token_12345")!
        #expect(HivraHostDeepLinkParser.parse(insecurePublic) == nil)

        let badClaim = URL(string: "hivra://host/enable?hub=https%3A%2F%2Fhivra.cloud&claim=bad_token")!
        #expect(HivraHostDeepLinkParser.parse(badClaim) == nil)

        let untrustedHttps = URL(string: "hivra://host/enable?hub=https%3A%2F%2Fattacker.example&claim=hvc_valid_claim_token_12345")!
        #expect(HivraHostDeepLinkParser.parse(untrustedHttps) == nil)
        #expect(HivraHostDeepLinkParser.parse(untrustedHttps, allowedOrigins: [URL(string: "https://attacker.example")!]) != nil)
    }

    @Test func agentsConnectDeepLinkParserValidatesHubAndExchangeCode() {
        let validCloud = URL(string: "hivra://agents/connect?hub=https%3A%2F%2Fhivra.cloud&code=hvx_0123456789abcdef0123456789")!
        let parsed = HivraHostDeepLinkParser.parseAgentsConnect(validCloud)
        #expect(parsed != nil)
        #expect(parsed?.hubURL.absoluteString == "https://hivra.cloud")
        #expect(parsed?.exchangeCode == "hvx_0123456789abcdef0123456789")

        let validLocal = URL(string: "hivra://agents/connect?hub=http%3A%2F%2F127.0.0.1%3A3000&code=hvx_0123456789abcdef0123456789")!
        #expect(HivraHostDeepLinkParser.parseAgentsConnect(validLocal) != nil)

        let insecure = URL(string: "hivra://agents/connect?hub=http%3A%2F%2Fexample.com&code=hvx_0123456789abcdef0123456789")!
        #expect(HivraHostDeepLinkParser.parseAgentsConnect(insecure) == nil)

        let badCode = URL(string: "hivra://agents/connect?hub=https%3A%2F%2Fhivra.cloud&code=short")!
        #expect(HivraHostDeepLinkParser.parseAgentsConnect(badCode) == nil)
    }
