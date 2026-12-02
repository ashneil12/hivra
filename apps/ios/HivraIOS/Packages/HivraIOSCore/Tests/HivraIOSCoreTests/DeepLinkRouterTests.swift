import Foundation
import XCTest
@testable import HivraIOSCore

final class DeepLinkRouterTests: XCTestCase {
    func testParsesValidDeepLinks() {
        XCTAssertEqual(
            DeepLinkRouter.parse(string: "hivra://chat/11111111-2222-3333-4444-555555555555"),
            .chat(instanceID: "11111111-2222-3333-4444-555555555555")
        )
        XCTAssertEqual(
            DeepLinkRouter.parse(string: "hivra://approval/inst_abc-123"),
            .approval(instanceID: "inst_abc-123")
        )
        XCTAssertEqual(
            DeepLinkRouter.parse(string: "hivra://launch"),
            .launch
        )
    }

    func testRejectsUnsafeOrUnknownDeepLinks() {
        XCTAssertNil(DeepLinkRouter.parse(string: "https://hivra.cloud/chat/abc"))
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://chat/../secret"))
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://chat/a/b"))
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://chat/"))
        XCTAssertNil(DeepLinkRouter.parse(string: "hivra://unknown/abc"))
    }
}
