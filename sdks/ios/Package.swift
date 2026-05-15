// swift-tools-version:5.9
//
// SwiftPM manifest for the Com0 iOS SDK. We deliberately keep the
// product surface minimal — Send, Verify, Push, ChatWidget — and let
// power users drop down to URLSession with the auth helpers if they
// need something exotic. The SDK targets iOS 14+ and macOS 11+ so
// app-extension hosts and modern macOS apps work without a separate
// distribution.

import PackageDescription

let package = Package(
    name: "Com0",
    platforms: [
        .iOS(.v14),
        .macOS(.v11),
        .watchOS(.v7),
        .tvOS(.v14),
    ],
    products: [
        .library(name: "Com0", targets: ["Com0"]),
        .library(name: "Com0Push", targets: ["Com0Push"]),
    ],
    dependencies: [],
    targets: [
        .target(
            name: "Com0",
            dependencies: [],
            path: "Sources/Com0"
        ),
        .target(
            name: "Com0Push",
            dependencies: ["Com0"],
            path: "Sources/Com0Push"
        ),
        .testTarget(
            name: "Com0Tests",
            dependencies: ["Com0"],
            path: "Tests/Com0Tests"
        ),
    ]
)
