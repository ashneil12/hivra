// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "HivraIOSCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "HivraIOSCore",
            targets: ["HivraIOSCore"]
        ),
    ],
    targets: [
        .target(
            name: "HivraIOSCore",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "HivraIOSCoreTests",
            dependencies: ["HivraIOSCore"],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
