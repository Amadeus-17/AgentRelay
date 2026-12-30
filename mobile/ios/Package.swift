// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "AgentRelayCore",
    platforms: [
        .macOS(.v13),
        .iOS(.v15),
    ],
    products: [
        .library(
            name: "AgentRelayCore",
            targets: ["AgentRelayCore"]
        ),
    ],
    targets: [
        .target(
            name: "AgentRelayCore",
            path: "App/App/Core"
        ),
        .testTarget(
            name: "AgentRelayCoreTests",
            dependencies: ["AgentRelayCore"],
            path: "Tests/AgentRelayCoreTests"
        ),
    ]
)
